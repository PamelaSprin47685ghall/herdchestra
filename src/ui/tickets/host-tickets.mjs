// Host tickets: each method crosses at most one await boundary and reports a
// discriminated result. Failures are diagnosed and never thrown to the host.

import { availableEffortLevels } from "../runtime/effort-levels.mjs";
import { availableModels, resolveAvailableModel } from "../runtime/model-catalog.mjs";
import { routeSurfaceEvent } from "../runtime/tui-fence/index.mjs";
import { rememberUsedModel } from "../runtime/recent-models.mjs";
import { forkReplyTicket } from "./fork-reply.mjs";
import { projectSettingsTicket } from "./project-settings.mjs";
import { decodeAttachments, decodeText } from "./attachments.mjs";

const THINKING_LEVELS = new Set(["inherit", "off", "auto", "minimal", "low", "medium", "high", "xhigh", "max"]);
const PLAN_REVIEW_CHOICES = new Set(["execute", "compact", "keep", "refine", "save"]);
const MAX_SURFACE_KEYS = 512;

function resolvePlanChoice(ctx, requested) {
	if (typeof requested !== "string") return undefined;
	const raw = requested.trim();
	if (PLAN_REVIEW_CHOICES.has(raw)) return raw;
	const lower = raw.toLowerCase();
	if (PLAN_REVIEW_CHOICES.has(lower)) return lower;
	let pending;
	try {
		pending = ctx?.getPendingPlanReview?.();
	} catch {
		pending = undefined;
	}
	for (const option of Array.isArray(pending?.options) ? pending.options : []) {
		if (option?.label === requested || option?.id === requested) return option.id;
	}
	return undefined;
}

function reportExtras(ctx, pi, extra, model) {
	const levels = availableEffortLevels(ctx, pi, model) ?? (model ? [] : undefined);
	const reported = {
		...extra,
		...(levels !== undefined ? { thinkingLevels: levels } : {}),
	};
	return {
		...(Object.keys(reported).length ? { reported } : {}),
		...(levels !== undefined ? { thinkingLevels: levels } : {}),
	};
}

export function createHostTickets({
	adapter,
	pi,
	ctx,
	diagnostics,
	getServer,
	getEditor,
	getSurfaceRuntime,
	userAbort,
} = {}) {
	const fail = (domain, error) => {
		diagnostics?.record?.(domain, error);
		return { ok: false };
	};

	async function switchModel(model) {
		if (!model) return { ok: false, code: "unknown_model" };
		if (typeof pi?.setModel !== "function") return { ok: false, code: "unsupported" };
		try {
			if (await pi.setModel(model) === false) return { ok: false, code: "model_rejected" };
			return { ok: true, ...reportExtras(ctx, pi, {
				model: { provider: model.provider, id: model.id },
				thinkingLevel: pi.getThinkingLevel?.() ?? null,
			}, model) };
		} catch (error) {
			return fail("set-model", error);
		}
	}

	return {
		forkReplyTicket: input => forkReplyTicket(ctx, pi, input),
		projectSettingsTicket: command => projectSettingsTicket(adapter, command),
		async startServerTicket(start) {
			try {
				return { ok: true, value: await start?.() };
			} catch (error) {
				return fail("start-server", error);
			}
		},
		async stopServerTicket() {
			try {
				await getServer()?.close?.();
				return { ok: true };
			} catch (error) {
				return fail("stop-server", error);
			}
		},
		async broadcastFrameTicket(frame) {
			try {
				getServer()?.broadcast?.(frame);
				return { ok: true };
			} catch (error) {
				return fail("broadcast", error);
			}
		},
		async sendClientFrameTicket({ clientId, frame } = {}) {
			try {
				getServer()?.sendToClient?.(clientId, frame);
				return { ok: true };
			} catch (error) {
				return fail("send-client", error);
			}
		},
		async submitComposerTicket({ text, mode, attachments = [] } = {}) {
			try {
				let content = typeof text === "string" ? text : String(text ?? "");
				const checked = decodeAttachments(attachments);
				if (!checked.ok) return checked;
				const decoded = checked.decoded;
				const buildPayload = () => {
					if (!decoded.length) return content;
					const textParts = [
						content,
						...decoded
							.filter((item) => item.mimeType.startsWith("text/"))
							.map((item) => decodeText(item.bytes)),
					].filter(Boolean);
					return [
						...(textParts.length ? [{ type: "text", text: textParts.join("\n\n") }] : []),
						...decoded
							.filter((item) => item.mimeType.startsWith("image/"))
							.map((item) => ({ type: "image", mimeType: item.mimeType, data: item.data })),
					];
				};
				// Exact picker selections also work on hosts where /model opens a
				// terminal-only dialog. Leave role aliases and effort syntax to OMP.
				const selector = !decoded.length && /^\/models?[ \t]+(\S+)$/.exec(content.trim())?.[1];
				if (selector && (!mode || mode === "default")) {
					const match = availableModels(ctx).find(m => m.provider + "/" + m.id === selector);
					if (match) {
						const result = await switchModel(match);
						if (result.ok) {
							try {
								const editor = getEditor?.();
								if (editor?.getText?.()?.trim() === content.trim() &&
									!editor.pendingImages?.length && !editor.pendingTexts?.length) editor.setText?.("");
							} catch (error) {
								diagnostics?.record?.("clear-model-command", error);
							}
						}
						return result;
					}
				}
				if (mode === "interrupt") {
					if (typeof pi?.sendUserMessage !== "function") return { ok: false, code: "unsupported" };
					if (typeof userAbort === "function") {
						try {
							userAbort(ctx, { kind: "USER_ABORT", source: "web" });
						} catch (error) {
							return fail("abort-gate", error);
						}
					}
					if (typeof ctx?.abort === "function") {
						await Promise.resolve(ctx.abort());
					}
					await pi.sendUserMessage(buildPayload());
					return { ok: true };
				}
				if (mode === "steer" || mode === "aside" || mode === "followUp") {
					if (typeof pi?.sendUserMessage !== "function") return { ok: false, code: "unsupported" };
					await pi.sendUserMessage(buildPayload(), { deliverAs: mode });
					return { ok: true };
				}
				const defaultEditor = getEditor();
				if (defaultEditor?.disableSubmit) return { ok: false, code: "editor_not_ready" };
				// submitRemote replaces the terminal draft. A retry from another
				// client must never send pending attachments or overwrite text.
				if (content === "/retry" && !decoded.length && defaultEditor) {
					const draft = defaultEditor.getText?.();
					if ((draft && draft !== content) || defaultEditor.pendingImages?.length || defaultEditor.pendingTexts?.length) {
						return { ok: false, code: "draft_conflict" };
					}
				}
				if (decoded.length) {
					const editor = defaultEditor;
					const canAttachImages =
						typeof editor?.attachImage === "function" ||
						(typeof editor?.insertText === "function" && Array.isArray(editor?.pendingImageLinks));
					if (
						!editor ||
						typeof editor.setText !== "function" ||
						typeof editor.getText !== "function" ||
						typeof editor.insertTextAttachment !== "function" ||
						!Array.isArray(editor.pendingImages) ||
						(decoded.some((item) => item.mimeType.startsWith("image/")) && !canAttachImages) ||
						(typeof editor.submitRemote !== "function" && typeof editor.submit !== "function")
					) {
						return { ok: false, code: "editor_unavailable" };
					}
					const previousText = editor.getText();
					const previousCursor = editor.getCursor?.();
					if (
						(previousText && previousText !== content) ||
						editor.pendingImages.length ||
						editor.pendingTexts?.length
					) {
						return { ok: false, code: "draft_conflict" };
					}
					try {
						editor.setText(content);
						for (const item of decoded) {
							if (item.mimeType.startsWith("image/")) {
								if (typeof editor.attachImage === "function") {
									editor.attachImage({ mimeType: item.mimeType, data: item.data });
								} else {
									editor.pendingImages.push({
										type: "image",
										mimeType: item.mimeType,
										data: item.data,
									});
									editor.pendingImageLinks.push(undefined);
									editor.insertText(`[Image #${editor.pendingImages.length}]`);
								}
							} else {
								editor.insertTextAttachment(decodeText(item.bytes));
							}
						}
						if (typeof editor.getText === "function") content = editor.getText();
						if (typeof editor.submitRemote === "function") editor.submitRemote(content);
						else editor.submit();
						return { ok: false, code: "submission_unconfirmed" };
					} catch (error) {
						try {
							if (typeof editor.clearDraft === "function") editor.clearDraft();
							else {
								editor.pendingImages.length = 0;
								if (Array.isArray(editor.pendingImageLinks)) editor.pendingImageLinks.length = 0;
								if (Array.isArray(editor.pendingTexts)) editor.pendingTexts.length = 0;
							}
							editor.setText(previousText, {
								cursor: previousCursor?.line === 0 && previousCursor?.col === 0 ? "start" : "end",
							});
						} catch {
							// Preserve the original failure.
						}
						throw error;
					}
				}
				const editor = getEditor();
				if (typeof editor?.submitRemote === "function") {
					editor.submitRemote(content);
					return { ok: true };
				}
				if (typeof editor?.setText === "function" && typeof editor?.submit === "function") {
					if (typeof editor.getText !== "function" || editor.getText() !== content) {
						editor.setText(content);
					}
					editor.submit();
					return { ok: true };
				}
				if (/^[/!$]/.test(content.trimStart())) return { ok: false, code: "editor_unavailable" };
				if (typeof pi?.sendUserMessage !== "function") return { ok: false, code: "unsupported" };
				await pi.sendUserMessage(content);
				return { ok: true };
			} catch (error) {
				return fail("submit-composer", error);
			}
		},
		async syncEditorDraftTicket({ text } = {}) {
			try {
				const expected = typeof text === "string" ? text : "";
				const editor = getEditor();
				if (typeof editor?.applyRemoteDraft === "function") {
					const written = editor.applyRemoteDraft({ text: expected });
					if (written === false) return { ok: false, code: "unverified" };
					if (typeof editor.getText === "function" && editor.getText() !== expected) {
						return { ok: false, code: "unverified" };
					}
					return { ok: true };
				}
				if (typeof editor?.setText === "function") {
					editor.setText(expected);
					if (typeof editor.getText === "function" && editor.getText() !== expected) {
						return { ok: false, code: "unverified" };
					}
					return { ok: true };
				}
				return { ok: false, code: "no-editor" };
			} catch (error) {
				return fail("sync-draft", error);
			}
		},
		async abortSessionTicket() {
			try {
				if (typeof ctx?.abort !== "function") return { ok: false, code: "unsupported" };
				if (typeof userAbort === "function") {
					try {
						userAbort(ctx, { kind: "USER_ABORT", source: "web" });
					} catch (error) {
						return fail("abort-gate", error);
					}
				}
				ctx.abort();
				return { ok: true };
			} catch (error) {
				return fail("abort", error);
			}
		},
		async rememberModelTicket({ sessionId }) {
			try {
				const session = adapter.sessionInfo();
				if (sessionId && session.id === sessionId) {
					rememberUsedModel(adapter.agentDirectory?.(), session.cwd, adapter.currentModel());
				}
			} catch (error) {
				diagnostics?.record?.("remember-model", error);
			}
			return { ok: true };
		},
		async setModelTicket({ provider, modelId, newSession } = {}) {
			if (newSession) {
				const session = adapter.sessionInfo();
				const current = adapter.currentModel();
				if (!session.id || session.id !== newSession.sessionId || session.cwd !== newSession.directory ||
					!current || current.provider + "/" + current.id !== newSession.startupModel ||
					adapter.branch().some(entry => entry.type === "message" && entry.message?.role === "user")) {
					return { ok: true };
				}
				const model = availableModels(ctx).find(m => m.provider === provider && m.id === modelId);
				if (!model) return { ok: false, code: "recent_model_unavailable" };
				return switchModel(model);
			}
			return switchModel(resolveAvailableModel(ctx, provider, modelId));
		},
		async setThinkingTicket({ level } = {}) {
			try {
				if (typeof pi?.setThinkingLevel !== "function") return { ok: false, code: "unsupported" };
				const levels = availableEffortLevels(ctx, pi);
				if (!THINKING_LEVELS.has(level) || (levels && !levels.includes(level))) {
					return { ok: false, code: "invalid_level" };
				}
				pi.setThinkingLevel(level);
				const current = pi?.getThinkingLevel?.();
				return {
					ok: true,
					...reportExtras(ctx, pi, current !== undefined ? { thinkingLevel: current } : {}),
				};
			} catch (error) {
				return fail("set-thinking", error);
			}
		},
		async setModeTicket(payload) {
			try {
				if (typeof ctx?.sessionModes?.set !== "function") return { ok: false, code: "unsupported" };
				const { clientId: _clientId, requestId: _requestId, newSession, ...request } = payload ?? {};
				if (newSession) {
					const session = adapter.sessionInfo();
					if (!session.id || session.id !== newSession.sessionId || session.cwd !== newSession.directory ||
						adapter.branch().some(entry => entry.type === "message" && entry.message?.role === "user")) return { ok: true };
				}
				const result = await ctx.sessionModes.set(request);
				if (result?.ok === false) {
					return { ok: false, code: result.code ?? "mode_rejected", value: result };
				}
				if (result?.ok !== true) return { ok: false, code: "mode_unconfirmed" };
				return {
					ok: true,
					value: result,
					...(result.state ? { reported: { modes: result.state } } : {}),
				};
			} catch (error) {
				return fail("set-mode", error);
			}
		},
		async resolvePlanReviewTicket({ reviewId, choice, input } = {}) {
			try {
				if (typeof ctx?.resolvePlanReview !== "function") return { ok: false, code: "unsupported" };
				const choiceId = resolvePlanChoice(ctx, choice);
				if (!choiceId) return { ok: false, code: "invalid_choice" };
				const resolved = ctx.resolvePlanReview(reviewId, choiceId, input);
				return resolved === false ? { ok: false, code: "not_resolved" } : { ok: true, value: resolved };
			} catch (error) {
				return fail("plan-review", error);
			}
		},
		async routeSurfaceEventTicket(event) {
			try {
				return routeSurfaceEvent({ ...(getSurfaceRuntime?.() ?? {}), event });
			} catch (error) {
				return fail("surface-event", error);
			}
		},
		async injectSurfaceKeysTicket({ data } = {}) {
			try {
				if (typeof data !== "string" || !data || data.length > MAX_SURFACE_KEYS) {
					return { ok: false, code: "invalid_keys" };
				}
				return routeSurfaceEvent({
					...(getSurfaceRuntime?.() ?? {}),
					event: { ev: "keys", data },
				});
			} catch (error) {
				return fail("surface-keys", error);
			}
		},
		async refreshSessionsTicket({ cwd } = {}) {
			try {
				return { ok: true, value: await adapter?.listProjectSessions?.(cwd) };
			} catch (error) {
				return fail("refresh-sessions", error);
			}
		},
	};
}

// One rule set for what a ticket result means. A ticket answers; this module
// says which answers commit state and which ones travel to a client.
//
// Two callers share it, so neither may own it: the Station commits the `meta`
// outcome itself (its commit already broadcasts), and the wiring carries the
// receipt and the toast out. Splitting the rule across both callers meant a new
// outcome kind had to be added twice, and that the "meta is already committed"
// invariant had no single home.

// Action labels let generic failures read naturally without exposing the
// internal event name.
const EVENT_ACTIONS = Object.freeze({
	syncEditorDraft: "同步草稿",
	submitComposer: "发送消息",
	openSubagent: "打开子代理对话",
	submitSubagent: "向子代理发送消息",
	abortSubagent: "中止子代理生成",
	abort: "中止当前生成",
	setModel: "切换模型",
	setThinking: "切换思考强度",
	setMode: "切换模式",
	resolvePlanReview: "提交计划审阅结果",
	broadcastFrame: "推送界面更新",
	sendClientFrame: "发送界面帧",
	refreshSessions: "刷新会话列表",
	startServer: "启动本地 Web 服务",
	stopServer: "停止本地 Web 服务",
});

const TICKET_ERROR_MESSAGES = Object.freeze({
	unsupported: "当前会话不支持这个操作；请在交互式终端会话中重试。",
	editor_not_ready: "终端编辑器尚未就绪，请稍等片刻再发送。",
	editor_unavailable: "没有可用的终端编辑器，消息未发送；请在终端中直接输入后重试。",
	draft_conflict: "终端编辑器里的草稿已被改动，为避免覆盖没有发送；请先确认草稿内容。",
	submission_unconfirmed: "消息已尝试写入终端，但提交结果尚未确认；请先核对终端内容，避免重复发送。",
	unverified: "草稿同步结果未能核实，请检查终端编辑器中的当前内容。",
	"no-editor": "当前会话没有可用的终端编辑器，草稿未同步。",
	recent_model_unavailable: "上次使用的模型当前不可用，已沿用 OMP 启动模型。",
	unknown_model: "找不到所选模型，请刷新模型列表后重新选择。",
	model_rejected: "模型切换未被接受，请换一个模型再试。",
	invalid_level: "当前模型不支持所选的思考强度，请换一个档位。",
	mode_unconfirmed: "会话模式切换结果尚未确认，请稍后检查当前模式。",
	conflict: "请先退出当前的 Plan、Vibe 或目标模式，再切换模式。",
	disabled: "OMP 已禁用该模式或扩展模式控制，请检查宿主配置。",
	busy: "会话正在运行或恢复，请在空闲后重试。",
	mode_rejected: "当前会话不接受这次模式切换，请检查后重试。",
	invalid_choice: "计划审阅的选项无效，请刷新后重新选择。",
	not_resolved: "计划审阅未能提交，请重试。",
	invalid_keys: "发送的按键内容无效或过长，未注入终端。",
	invalid_attachments: "附件数量超过限制，请减少附件后重试。",
	invalid_attachment: "附件格式无效，请检查后重新选择。",
	attachment_too_large: "附件过大，请压缩或减少数量后重试。",
	unsupported_attachment: "不支持该附件类型，请改用图片或文本文件。",
	invalid_attachment_type: "附件内容与类型不匹配，请重新选择文件。",
	instance_gone: "该会话已关闭或已断开，请刷新会话列表后重新打开。",
	not_connected: "与本地服务的连接已断开，操作未发送；请等待重连后重试。",
	selection_superseded: "选择已变化，已切换到最新会话；请重新确认后再操作。",
	result_unknown: "操作结果尚未确认，请先核对当前状态再决定是否重试。",
	timeout: "操作超时，结果尚未确认；请先核对当前状态再决定是否重试。",
	offline: "当前离线，操作未发送；请等待重连后重试。",
	unauthorized: "访问凭据已失效，请重新打开带访问令牌的链接。",
	unknown_session: "找不到该会话，请刷新会话列表后再试。",
	launch_failed: "会话启动失败，请检查终端环境后重试。",
	registration_timeout: "会话启动后未能及时注册，请稍后刷新会话列表。",
	registration_failed: "会话注册失败，请稍后重试。",
	invalid_cwd: "启动目录无效，未创建会话；请检查工作目录后重试。",
	unavailable: "当前宿主的这项能力不可用，操作未执行。",
	invalid_limit: "分页参数无效，请刷新后重试。",
	stale_cursor: "历史记录已更新，请重新加载。",
	subagent_not_found: "找不到该子代理，可能已清理；请刷新后重试。",
	subagent_unavailable: "该子代理会话当前不可用；请等待它运行后重试。",
	subagent_revive_failed: "无法恢复该子代理会话；请稍后重试。",
	subagent_prompt_rejected: "子代理未接受这条消息；请确认其状态后重试。",
	subagent_send_failed: "向子代理发送消息失败，请重试。",
	subagent_abort_failed: "中止子代理失败，请重试。",
});

function eventActionLabel(eventType) {
	return typeof eventType === "string" && Object.hasOwn(EVENT_ACTIONS, eventType)
		? EVENT_ACTIONS[eventType]
		: "本次操作";
}

/**
 * Turn a failed ticket code into a readable Chinese message for the user.
 * Never leaks the internal event type or raw error code.
 */
export function describeTicketError(eventType, code) {
	const key = typeof code === "string" ? code.trim() : "";
	if (key !== "" && key !== "failed" && Object.hasOwn(TICKET_ERROR_MESSAGES, key)) {
		return TICKET_ERROR_MESSAGES[key];
	}
	return `${eventActionLabel(eventType)}未成功，请重试；若问题持续，请查看诊断信息。`;
}

/**
 * Interpret a ticket result into broadcast decisions. Pure: no station, no host.
 *
 * @returns {{ outcomes: Array<{kind: "meta", patch: object} | {kind: "receipt", clientId: string, requestId: string, ok: boolean, code?: string} | {kind: "toast", level: string, message: string}> }}
 */
export function ticketResultOutcomes(event, result) {
	const outcomes = [];
	const { clientId, requestId } = event?.payload ?? {};
	if (result?.ok !== false && result?.reported) {
		outcomes.push({ kind: "meta", patch: result.reported });
	}
	if (clientId && requestId) {
		outcomes.push({ kind: "receipt", clientId, requestId, ok: result?.ok !== false, code: result?.code });
	}
	if (result?.ok === false) {
		outcomes.push({
			kind: "toast",
			level: "error",
			message: describeTicketError(event?.type, result?.code),
		});
	}
	return { outcomes };
}

/**
 * Commit the outcomes that are state, hand back the ones that are transport.
 * `commit` is the Station's own meta commit, injected so this stays pure.
 */
export function commitTicketResult(commit, event, result) {
	const { outcomes } = ticketResultOutcomes(event, result);
	const rest = [];
	for (const outcome of outcomes) {
		// A meta patch is a state commit, and the commit broadcasts its own frame:
		// the wiring must not send it a second time.
		if (outcome.kind === "meta") commit(outcome.patch);
		else rest.push(outcome);
	}
	return { outcomes: rest };
}

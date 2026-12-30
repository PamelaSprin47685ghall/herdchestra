import { deliveries, interactionDefaults, sendKeys, type Interaction } from "./preferences";
// Each row describes one operation in context. Each alternative is a complete key combination.
type Shortcut = {
	action: string;
	keys: string[];
};
type Group = { title: string; rows: Shortcut[]; note?: string };

const general: Group = {
	title: "通用",
	rows: [
		{ action: "搜索所有对话和消息", keys: ["Mod+K"] },
		{ action: "选择全局搜索结果", keys: ["↑", "↓"] },
		{ action: "打开搜索结果", keys: ["Enter"] },
		{ action: "打开或关闭快捷键列表", keys: ["Mod+/"] },
		{ action: "关闭弹窗、菜单或隐藏引用按钮", keys: ["Esc"] },
	],
};

function composer(prefs: Interaction): Group {
	const shortcut = sendKeys[prefs.sendKey];
	return {
		title: "消息输入框",
		note: "多行草稿需在开头按 ↑ 或在末尾按 ↓。",
		rows: [
			{ action: `发送消息，运行中默认${deliveries[prefs.delivery]}`, keys: [shortcut] },
			...(prefs.emptyStop ? [{ action: "运行中输入框为空时停止任务", keys: ["Enter"] }] : []),
			{ action: "换行", keys: prefs.sendKey === "enter" ? ["Shift+Enter"] : ["Enter", "Shift+Enter"] },
			{ action: "填入灰色输入建议", keys: ["Tab", "→"] },
			{ action: "本次忽略输入建议", keys: ["Esc"] },
			{ action: "浏览输入历史或恢复草稿", keys: ["↑", "↓"] },
			{ action: "粘贴图片作为附件", keys: ["Mod+V"] },
		],
	};
}

const completion: Group = {
	title: "命令补全",
	rows: [
		{ action: "在输入框开头打开命令补全", keys: ["/"] },
		{ action: "选择上一项或下一项", keys: ["↑", "↓"] },
		{ action: "接受当前补全", keys: ["Tab", "Enter"] },
		{ action: "关闭补全列表", keys: ["Esc"] },
	],
};

const bookmarks: Group = {
	title: "回合书签",
	rows: [
		{ action: "跳到上一个或下一个书签", keys: ["←", "→"] },
		{ action: "跳到首个或末个书签", keys: ["Home", "End"] },
		{ action: "展开或收起当前书签", keys: ["Enter", "空格"] },
		{ action: "移动选区终点", keys: ["Shift+←", "Shift+→"] },
		{ action: "选到首个或末个书签", keys: ["Shift+Home", "Shift+End"] },
		{ action: "确认范围，收起中间回合", keys: ["Shift+Enter", "Shift+空格"] },
		{ action: "取消拖选或待加载的跳转", keys: ["Esc"] },
	],
};

const tabs: Group = {
	title: "主会话与子代理标签页",
	rows: [
		{ action: "切换到相邻标签页", keys: ["←", "→"] },
		{ action: "切换到首个或末个标签页", keys: ["Home", "End"] },
	],
};

const steps: Group = {
	title: "执行步骤",
	rows: [
		{ action: "向上回看，暂停跟随", keys: ["↑", "PageUp", "Home"] },
		{ action: "回到底部", keys: ["PageDown", "End"] },
	],
};

const editing: Group = {
	title: "编辑与确认",
	rows: [
		{ action: "保存会话名称", keys: ["Enter"] },
		{ action: "取消重命名", keys: ["Esc"] },
		{ action: "在目录输入框确认切换", keys: ["Enter"] },
		{ action: "提交交互式编辑器的内容", keys: ["Mod+Enter"] },
	],
};

const find: Group = {
	title: "对话搜索",
	rows: [
		{ action: "搜索当前对话", keys: ["Mod+F"] },
		{ action: "下一处匹配", keys: ["Enter", "↓"] },
		{ action: "上一处匹配", keys: ["Shift+Enter", "↑"] },
	],
};

export function shortcutGuide(hasConversationSearch: boolean, prefs = interactionDefaults) {
	const columns = [
		[general, composer(prefs), completion, hasConversationSearch ? find : steps],
		[bookmarks, tabs, ...(hasConversationSearch ? [steps] : []), editing],
	];
	const rows = columns.flatMap(groups => groups.flatMap(group => group.rows));
	const bindings = new Set(rows.flatMap(row => row.keys));
	return { columns, actions: rows.length, bindings: bindings.size };
}

export function isShortcutHelp(event: KeyboardEvent) {
	return !event.defaultPrevented && !event.isComposing && event.keyCode !== 229 &&
		!event.shiftKey && !event.altKey && event.ctrlKey !== event.metaKey &&
		(event.key === "/" || event.code === "Slash");
}

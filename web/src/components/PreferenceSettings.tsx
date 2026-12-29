import { useState } from "react";
import { RotateCcw } from "lucide-react";
import { Switch } from "@herd/deer-flow-ui/ui/switch";
import type { useBrowserPreferences } from "../hooks/use-preferences";
import { deliveries, preferenceDefaults, sendKeys, type Preferences } from "../lib/preferences";

type Toggle = Exclude<keyof Preferences, "sendKey" | "delivery">;
export type PreferenceProps = ReturnType<typeof useBrowserPreferences> & { preview: () => void };

function permission() {
	return "Notification" in window && window.isSecureContext && typeof Notification.requestPermission === "function" ? Notification.permission : "unsupported";
}

export function PreferenceSettings({ page, value, change, temporary, preview }: PreferenceProps & {
	page: "reading" | "interaction";
}) {
	const [access, setAccess] = useState(permission);
	function label(key: keyof Preferences, title: string, hint?: string) {
		return <div>
			<div className="appearance-label">{title}
				{value[key] !== preferenceDefaults[key] && <button type="button" aria-label={`重置${title}`}
					onClick={() => change({ [key]: preferenceDefaults[key] })}><RotateCcw size={13} /></button>}
			</div>
			{hint && <p>{hint}</p>}
		</div>;
	}
	function toggle(key: Toggle, title: string, hint?: string) {
		return <div className="preference-row">
			{label(key, title, hint)}
			<Switch checked={value[key]} aria-label={title} onCheckedChange={checked => {
				change({ [key]: checked });
				if (checked && key === "sound") preview();
				if (checked && key === "notify" && permission() === "default") {
					void Notification.requestPermission().then(setAccess).catch(() => setAccess("unsupported"));
				}
			}} />
		</div>;
	}
	function options(key: "sendKey" | "delivery", title: string, hint: string) {
		return <div className="appearance-row" role="group" aria-label={title}>
			{label(key, title, hint)}
			<div className="appearance-options">
				{Object.entries(key === "sendKey" ? sendKeys : deliveries).map(([id, name]) =>
					<button key={id} type="button" aria-pressed={value[key] === id} onClick={() => change({ [key]: id })}>{name}</button>)}
			</div>
		</div>;
	}
	return <>
		<p className="settings-note" role="status">{temporary ? "浏览器无法保存偏好，本次修改仅在当前页面生效。" : "自动保存到此浏览器，适用于所有项目。"}</p>
		<div className="appearance-scroll preference-list" key={page}>
			{page === "reading" ? <>
				<h3>执行过程</h3>
				{toggle("thinking", "默认展开思考过程", "显示可用的思考记录，同时保留最终回答。")}
				{toggle("tools", "默认展开工具调用", "展开最近一次有结果的工具，仍可手动切换。")}
				<h3>代码块</h3>
				{toggle("wrap", "代码块自动换行")}
				{toggle("numbers", "代码块显示行号")}
				<h3>消息与阅读</h3>
				{toggle("time", "显示消息时间", "使用本地时间，点按时间可查看精确到秒的日期和时间。")}
				{toggle("duration", "显示回复耗时", "从开始处理到回复结束，包含工具调用和自动重试，不含排队。")}
				{toggle("tokens", "显示 Token 用量", "显示顶部上下文用量和子代理 Token 数。")}
				{toggle("follow", "自动跟随最新回复", "上翻阅读时暂停跟随。")}
				{toggle("foldPrompt", "长用户消息自动折叠", "超过六行时显示预览，可手动展开。")}
			</> : <>
				<h3>发送</h3>
				{options("sendKey", "发送快捷键", value.sendKey === "enter" ? "Shift+Enter 换行" : "Enter 或 Shift+Enter 换行")}
				{options("delivery", "运行中默认发送方式", "仅影响快捷键发送。")}
				{toggle("emptyStop", "空输入时按 Enter 停止生成", "关闭后仍可点击停止按钮。")}
				<h3>回复提醒</h3>
				{toggle("notify", "回复完成通知", value.notify && access !== "granted"
					? "系统通知不可用，当前仅显示页内提示。"
					: "当前会话回复完成时在页内提示。切到后台后优先使用系统通知。")}
				{toggle("sound", "回复完成提示音", "开启时试听一次。刷新页面后，首次点击或按键可启用声音。")}
			</>}
		</div>
	</>;
}

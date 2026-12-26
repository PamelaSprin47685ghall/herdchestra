import { Monitor, Moon, RotateCcw, Sun } from "lucide-react";
import type { useAppearance } from "../hooks/use-appearance";
import { choices, defaults, sizes, type Appearance } from "../lib/appearance";

const themeIcons = { light: Sun, dark: Moon, system: Monitor };

export function AppearanceSettings({ value, change, temporary }: ReturnType<typeof useAppearance>) {
	function label(key: keyof Appearance, name: string) {
		return <div className="appearance-label">
			{name}
			{value[key] !== defaults[key] && <button type="button" aria-label={`重置${name}`}
				title={`重置${name}`} onClick={() => change({ [key]: defaults[key] })}>
				<RotateCcw size={13} />
			</button>}
		</div>;
	}

	function options(key: keyof typeof choices, name: string) {
		return <div className="appearance-row" role="group" aria-label={name}>
			{label(key, name)}
			<div className="appearance-options">
				{Object.entries(choices[key]).map(([id, text]) => {
					const Icon = key === "theme" ? themeIcons[id as keyof typeof themeIcons] : null;
					return <button type="button" key={id} aria-pressed={value[key] === id} onClick={() => change({ [key]: id })}>
						{Icon && <Icon size={15} />}{text}
					</button>;
				})}
			</div>
		</div>;
	}

	return <>
		<p className="settings-note" role="status">{temporary
			? "浏览器无法保存偏好，本次修改仅在当前页面生效。"
			: "自动保存到此浏览器，适用于所有项目。"}</p>
		<div className="appearance-preview" role="group" aria-label="实时预览" data-width={value.width}>
			<div>
				<h3>对话预览</h3>
				<p>工作台已就绪。Ready to go.</p>
				<code><span>const</span> status = <b>"ready"</b></code>
			</div>
		</div>
		<div className="appearance-scroll">
			{options("theme", "主题")}
			{options("font", "中文字体")}
			<div className="appearance-sizes">
				{(Object.keys(sizes) as (keyof typeof sizes)[]).map(key => {
					const { label: name, min, max } = sizes[key];
					return <div key={key} className="appearance-row">
						{label(key, name)}
						<div className="appearance-slider">
							<input type="range" aria-label={name} min={min} max={max} step={1}
								value={value[key]} aria-valuetext={value[key] + " 像素"}
								onChange={event => change({ [key]: event.currentTarget.valueAsNumber })} />
							<output>{value[key]} px</output>
						</div>
					</div>;
				})}
			</div>
			{options("leading", "对话行距")}
			{options("width", "对话宽度")}
			{options("density", "界面密度")}
		</div>
	</>;
}

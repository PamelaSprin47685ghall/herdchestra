import { useState } from "react";
import { Activity, Blocks, BookOpen, Keyboard, ChevronLeft, ChevronRight, Cpu, History, Palette, RotateCcw, X } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@herd/deer-flow-ui/ui/dialog";
import type { useAppearance } from "../hooks/use-appearance";
import { defaults } from "../lib/appearance";
import { readingDefaults, interactionDefaults } from "../lib/preferences";
import { PreferenceSettings, type PreferenceProps } from "./PreferenceSettings";
import { AppearanceSettings } from "./AppearanceSettings";
import type { Scope } from "../lib/runtime-settings";
import { ProjectSettings, type ProjectProps } from "./ProjectSettings";
import { NetworkDiagnostics } from "./NetworkDiagnostics";
import "../styles/settings.css";

const pages = {
	network: { label: "网络诊断", Icon: Activity },
	appearance: { label: "外观", Icon: Palette },
	reading: { label: "对话与阅读", Icon: BookOpen },
	interaction: { label: "输入与交互", Icon: Keyboard },
	models: { label: "模型与思考", Icon: Cpu },
	context: { label: "上下文与重试", Icon: History },
	herd: { label: "Herdchestra 编排", Icon: Blocks },
};
type Page = keyof typeof pages;
type Props = ProjectProps & { appearance: ReturnType<typeof useAppearance>; preferences: PreferenceProps };

export function SettingsCenter({ appearance, preferences, ...project }: Props) {
	const [page, setPage] = useState<Page>("appearance");
	const [scope, setScope] = useState<Scope>("project");
	const [index, setIndex] = useState(true);
	const [saving, setSaving] = useState(false);
	const local = page === "appearance" || page === "reading" || page === "interaction";
	function reset() {
		if (page === "appearance") appearance.change(defaults);
		else if (page === "reading") preferences.change(readingDefaults);
		else if (page === "interaction") preferences.change(interactionDefaults);
	}

	function link(id: Page, target?: Scope) {
		const { label, Icon } = pages[id];
		return <button type="button" key={(target ?? "") + id} aria-label={target && (target === "global" ? "全局默认值" : "项目设置") + " · " + label}
			aria-current={id === page && (!target || scope === target) ? "page" : undefined}
			disabled={saving} onClick={() => { if (target) setScope(target); setPage(id); setIndex(false); }}>
			<Icon size={17} />{label}<ChevronRight className="settings-mobile" size={16} />
		</button>;
	}

	return <Dialog open onOpenChange={open => { if (!open && !saving) project.onClose(); }}>
		<DialogContent className="settings-center" showCloseButton={false} data-index={index}>
			<DialogTitle className="sr-only">设置</DialogTitle>
			<DialogDescription className="sr-only">本机偏好、当前 OMP 的全局默认值和项目设置</DialogDescription>
			<button type="button" className="settings-close" aria-label="关闭设置" disabled={saving} onClick={project.onClose}><X size={19} /></button>
			<nav aria-label="设置分类">
				<h2>设置</h2>
				<h3>本机偏好</h3>
				{link("appearance")}
				{link("reading")}
				{link("interaction")}
				{link("network")}
				{(["global", "project"] as const).map(target => <div key={target}>
					<h3>{target === "global" ? "全局默认值" : "项目设置"}</h3>
					{link("models", target)}
					{link("context", target)}
					{link("herd", target)}
				</div>)}
			</nav>
			<section className="settings-detail" aria-label={pages[page].label}>
				<header>
					<button type="button" className="settings-mobile" aria-label="返回设置分类" disabled={saving} onClick={() => { setIndex(true); if (page === "network") setPage("appearance"); }}>
						<ChevronLeft size={22} />
					</button>
					<h2>{pages[page].label}</h2>
					{local && <button type="button" className="settings-reset" onClick={reset}>
						<RotateCcw size={14} />恢复默认
					</button>}
				</header>
				{page === "network" && <NetworkDiagnostics client={project.client} />}
				{page === "appearance" && <AppearanceSettings {...appearance} />}
				{(page === "reading" || page === "interaction") && <PreferenceSettings {...preferences} page={page} />}
				<ProjectSettings key={JSON.stringify([project.sessionId, project.directory])}
					{...project} scope={scope} page={local || page === "network" ? null : page} saving={saving} setSaving={setSaving} />
			</section>
		</DialogContent>
	</Dialog>;
}

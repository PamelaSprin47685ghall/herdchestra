export const appearanceKey = "herd.omp-ui.appearance.v1";
export const legacyThemeKey = "herd.omp-ui.theme";

export const sizes = {
	uiSize: { label: "界面字号", min: 12, max: 20, initial: 16 },
	textSize: { label: "对话正文字号", min: 12, max: 24, initial: 14 },
	codeSize: { label: "代码字号", min: 11, max: 22, initial: 13 },
} as const;

export const choices = {
	theme: { light: "浅色", dark: "深色", system: "跟随系统" },
	font: { system: "系统默认", sans: "思源黑体", serif: "思源宋体" },
	leading: { compact: "紧凑", normal: "标准", loose: "宽松" },
	width: { narrow: "窄", normal: "标准", wide: "宽", full: "全宽" },
	density: { compact: "紧凑", normal: "标准", loose: "宽松" },
} as const;

export type Appearance = Record<keyof typeof sizes, number> & {
	[K in keyof typeof choices]: keyof typeof choices[K];
};

export const defaults: Appearance = {
	theme: "dark", font: "system", leading: "normal", width: "normal", density: "normal",
	uiSize: sizes.uiSize.initial, textSize: sizes.textSize.initial, codeSize: sizes.codeSize.initial,
};

export function normalizeAppearance(raw: unknown): Appearance {
	const next = { ...defaults };
	if (!raw || typeof raw !== "object") return next;
	for (const [key, value] of Object.entries(raw)) {
		if (Object.hasOwn(sizes, key)) {
			const name = key as keyof typeof sizes;
			const { min, max } = sizes[name];
			if (Number.isInteger(value) && value >= min && value <= max) next[name] = value;
		} else if (Object.hasOwn(choices, key) && typeof value === "string" &&
			Object.hasOwn(choices[key as keyof typeof choices], value)) {
			Object.assign(next, { [key]: value });
		}
	}
	return next;
}

export function readAppearance(storage: Pick<Storage, "getItem">): Appearance {
	const json = storage.getItem(appearanceKey);
	if (json) {
		try { return normalizeAppearance(JSON.parse(json)); } catch { /* Fall back to the old theme. */ }
	}
	return normalizeAppearance({ theme: storage.getItem(legacyThemeKey) });
}

export function resolveTheme(theme: Appearance["theme"], dark: boolean) {
	return theme === "system" ? (dark ? "dark" : "light") : theme;
}

export function appearanceStyles(value: Appearance) {
	const leading = { compact: 1.35, normal: 22 / 14, loose: 1.9 }[value.leading];
	return {
		"font-size": value.uiSize / 16 * 100 + "%",
		"--conversation-size": value.textSize + "px",
		"--conversation-leading": Math.round(value.textSize * leading) + "px",
		"--code-size": value.codeSize + "px",
		"--conversation-width": { narrow: "680px", normal: "864px", wide: "1100px", full: "100%" }[value.width],
	};
}

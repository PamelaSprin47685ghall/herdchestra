// Minimal Chinese i18n shim for unmodified vendor DeerFlow workspace components.
const ZH = {
	clipboard: {
		copyToClipboard: "复制到剪贴板",
		copiedToClipboard: "已复制",
		failedToCopyToClipboard: "复制失败",
	},
} as const;

export function useI18n() {
	return { t: ZH, locale: "zh-CN" as const };
}

import { useEffect, useLayoutEffect, useState } from "react";
import { appearanceKey, appearanceStyles, defaults, normalizeAppearance, readAppearance, resolveTheme, type Appearance } from "../lib/appearance";

function initialAppearance() {
	try { return readAppearance(localStorage); } catch { return defaults; }
}

export function useAppearance() {
	const [value, setValue] = useState(initialAppearance);
	const [temporary, setTemporary] = useState(false);
	const [scheme] = useState(() => window.matchMedia("(prefers-color-scheme: dark)"));
	const [systemDark, setSystemDark] = useState(scheme.matches);
	const theme = resolveTheme(value.theme, systemDark);

	useEffect(() => {
		const follow = () => setSystemDark(scheme.matches);
		scheme.addEventListener("change", follow);
		follow();
		return () => scheme.removeEventListener("change", follow);
	}, [scheme]);

	useEffect(() => {
		if (value.font === "system") return;
		const sheet = document.querySelector<HTMLMetaElement>(`meta[name="font-${value.font}"]`);
		if (!sheet) return;
		const link = document.createElement("link");
		link.rel = "stylesheet";
		link.href = sheet.content;
		document.head.append(link);
		return () => link.remove();
	}, [value.font]);

	useLayoutEffect(() => {
		const root = document.documentElement;
		root.classList.toggle("dark", theme === "dark");
		root.dataset.han = value.font;
		root.dataset.density = value.density;
		for (const [key, css] of Object.entries(appearanceStyles(value))) root.style.setProperty(key, css);
	}, [value, theme]);

	function change(patch: Partial<Appearance>) {
		const next = normalizeAppearance({ ...value, ...patch });
		setValue(next);
		try {
			localStorage.setItem(appearanceKey, JSON.stringify(next));
			setTemporary(false);
		} catch {
			setTemporary(true);
		}
	}

	return { value, theme, change, temporary };
}

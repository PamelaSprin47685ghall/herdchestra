import { createContext, useContext, useState } from "react";
import { normalizePreferences, preferenceDefaults, preferencesKey, type Preferences } from "../lib/preferences";

const PreferencesContext = createContext<Preferences>(preferenceDefaults);
export const PreferencesProvider = PreferencesContext.Provider;
export function usePreferences() {
	return useContext(PreferencesContext);
}

export function useBrowserPreferences() {
	const [value, setValue] = useState(() => {
		try { return normalizePreferences(JSON.parse(localStorage.getItem(preferencesKey) ?? "null")); }
		catch { return preferenceDefaults; }
	});
	const [temporary, setTemporary] = useState(false);
	function change(patch: Partial<Preferences>) {
		const next = normalizePreferences({ ...value, ...patch });
		setValue(next);
		try {
			localStorage.setItem(preferencesKey, JSON.stringify(next));
			setTemporary(false);
		} catch {
			setTemporary(true);
		}
	}
	return { value, change, temporary };
}

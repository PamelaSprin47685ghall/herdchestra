import { isAbsolute, join } from "node:path";

// Existing restricted deployments always win, even with partial/invalid grants.
export function nativeProjectsEnabled(env = {}) {
	return env.HERD_OMP_NATIVE_PROJECTS === "on" &&
		["HERD_IMPORT_ROOT", "HERD_OMP_FILE_ACCESS", "HERD_OMP_FILE_SOCKET",
			"HERD_OMP_AGENT_SOCKET", "HERD_OMP_AGENT_TMUX", "HERD_OMP_AGENT_ONLY", "HERD_TRASH_SOCKET"]
			.every(key => env[key] === undefined);
}

export function nativePath(value, home) {
	if (typeof value !== "string" || !value || value.length > 4096 || /[\p{Cc}\u2028\u2029]/u.test(value)) return;
	if (value === "~") return home;
	if (value.startsWith("~/")) return join(home, value.slice(2));
	if (isAbsolute(value)) return value;
}

export function validFolderName(name) {
	return typeof name === "string" && !!name && name === name.trim() && name !== "." && name !== ".."
		&& !/[\\/\p{Cc}\u2028\u2029]/u.test(name) && Buffer.byteLength(name) <= 255;
}

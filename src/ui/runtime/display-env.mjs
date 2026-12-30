// Display environment discovery for Linux managers and tmux sessions spawned
// from tty/tmux contexts whose environment omitted the desktop display
// variables. GTK/AppIndicator (the tray binary and xdg-open) need DISPLAY.

import { existsSync } from "node:fs";

const X11_SOCKET_DIR = "/tmp/.X11-unix";
const MAX_DISPLAY = 32;

export function discoverLinuxDisplay({
	env = process.env,
	exists = existsSync,
	platform = process.platform,
} = {}) {
	if (platform !== "linux") return null;
	if (typeof env?.DISPLAY === "string" && env.DISPLAY.trim()) return env.DISPLAY.trim();
	for (let index = 0; index < MAX_DISPLAY; index += 1) {
		if (exists(`${X11_SOCKET_DIR}/X${index}`)) return `:${index}`;
	}
	return null;
}

export function ensureDisplayEnv(env = process.env, options = {}) {
	if (!env || typeof env !== "object") return env;
	if (env.DISPLAY || env.WAYLAND_DISPLAY) return env;
	const display = discoverLinuxDisplay({ env, ...options });
	if (display) env.DISPLAY = display;
	return env;
}

/** Explicit `-e KEY=VALUE` arguments for `tmux new-session`. */
export function displayEnvArgs(env = process.env, options = {}) {
	const source = { ...env };
	if (!source.DISPLAY && !source.WAYLAND_DISPLAY) {
		const display = discoverLinuxDisplay({ env: source, ...options });
		if (display) source.DISPLAY = display;
	}
	const args = [];
	for (const key of ["DISPLAY", "WAYLAND_DISPLAY", "XDG_CURRENT_DESKTOP"]) {
		const value = source[key];
		if (typeof value === "string" && value.trim()) args.push("-e", `${key}=${value.trim()}`);
	}
	return args;
}

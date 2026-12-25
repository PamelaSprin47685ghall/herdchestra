// Tray colors belong to the desktop, independently of the web app theme.
import { execFile } from "node:child_process";
import { win32 } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const PERSONALIZE = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize`;

async function query(file, args, signal) {
	try {
		const { stdout } = await run(file, args, {
			windowsHide: true, timeout: 800, maxBuffer: 4096, signal,
		});
		return stdout.trim();
	} catch {
		// Minimal desktops may lack the settings portal or the CLI tools.
		return "";
	}
}

// "auto" means no preference. A failed read leaves the last working icon in place.
export async function readTrayTheme(platform, signal, read = query) {
	if (platform === "win32") {
		const reg = win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "reg.exe");
		const value = await read(reg, ["query", PERSONALIZE, "/v", "SystemUsesLightTheme"], signal);
		const flag = /\bSystemUsesLightTheme\s+REG_DWORD\s+0x0*([01])\b/i.exec(value)?.[1];
		return flag === "1" ? "light" : flag === "0" ? "dark" : undefined;
	}
	if (platform !== "linux") return undefined;

	// Read works on both v1 and v2 portals. gdbus prints nested GVariants.
	const portal = await read("gdbus", [
		"call", "--session", "--dest", "org.freedesktop.portal.Desktop",
		"--object-path", "/org/freedesktop/portal/desktop",
		"--method", "org.freedesktop.portal.Settings.Read",
		"org.freedesktop.appearance", "color-scheme",
	], signal);
	const scheme = /\buint32\s+([012])\b/.exec(portal)?.[1];
	if (scheme === "1") return "dark";
	if (scheme === "2") return "light";
	if (signal?.aborted) return undefined;

	const setting = await read("gsettings", ["get", "org.gnome.desktop.interface", "color-scheme"], signal);
	if (setting === "'prefer-dark'") return "dark";
	if (setting === "'prefer-light'") return "light";
	if (setting === "'default'" || scheme === "0") return "auto";
	return undefined;
}

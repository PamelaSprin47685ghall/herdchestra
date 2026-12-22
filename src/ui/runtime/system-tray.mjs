// Cross-platform system tray adapter backed by `@trayjs/trayjs`.
// Uses precompiled per-platform binaries installed via optionalDependencies
// (no swift/Xcode CLT, python3+gi, or PowerShell runtime required).
// Dynamically imported so missing binaries or headless copies degrade gracefully.

import { fileURLToPath } from "node:url";
import { ensureDisplayEnv } from "./display-env.mjs";

const TRAY_ICON_44 = fileURLToPath(new URL("../../../resources/tray/tray-icon-44.png", import.meta.url));
const TRAY_ICON_TEMPLATE = fileURLToPath(new URL("../../../resources/tray/tray-icon-template.png", import.meta.url));
const TRAY_ICON_ICO = fileURLToPath(new URL("../../../resources/tray/tray-icon.ico", import.meta.url));

const STARTUP_TIMEOUT_MS = 3_000;
const DESTROY_TIMEOUT_MS = 1_500;
const OPEN_MENU_ID = "open";
const QUIT_MENU_ID = "quit";

function defaultIconPaths() {
	return {
		png: process.platform === "darwin" ? TRAY_ICON_TEMPLATE : TRAY_ICON_44,
		ico: TRAY_ICON_ICO,
	};
}

function buildMenuItems(tooltip, includeQuit = false) {
	const items = [{ id: OPEN_MENU_ID, title: tooltip || "打开 Herdchestra Web" }];
	if (includeQuit) {
		items.push({ id: QUIT_MENU_ID, title: "退出 Herdchestra" });
	}
	return items;
}

async function defaultLoadTray() {
	ensureDisplayEnv(process.env);
	const mod = await import("@trayjs/trayjs");
	if (typeof mod?.Tray !== "function") {
		throw new Error("@trayjs/trayjs 未导出 Tray 类。");
	}
	return mod.Tray;
}

export function createSystemTrayAdapter({
	loadTray = defaultLoadTray,
	icon = defaultIconPaths(),
	startupTimeoutMs = STARTUP_TIMEOUT_MS,
	destroyTimeoutMs = DESTROY_TIMEOUT_MS,
} = {}) {
	return {
		async create({ tooltip = "Herdchestra Web", onClick, onQuit } = {}) {
			const Tray = await loadTray();
			const menuItems = buildMenuItems(tooltip, typeof onQuit === "function");
			let tray;
			return await new Promise((resolve, reject) => {
				let settled = false;
				const timer = setTimeout(() => {
					settle(() => {
						try {
							tray?.quit?.();
						} catch {
							// Ignore cleanup errors on timeout.
						}
						reject(new Error("System tray startup timed out"));
					});
				}, startupTimeoutMs);

				function settle(fn) {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					fn();
				}

				try {
					tray = new Tray({
						icon,
						tooltip,
						onClicked: (id) => {
							if (id === OPEN_MENU_ID) onClick?.();
							else if (id === QUIT_MENU_ID) onQuit?.();
						},
					});
					tray.once("ready", () => {
						try {
							tray.setMenu?.(menuItems);
						} catch {
							// Keep the tray alive even if the initial menu push fails.
						}
						settle(() => resolve(tray));
					});
					tray.once("close", (code) => {
						settle(() => reject(new Error(`System tray exited (code=${code ?? "unknown"})`)));
					});
				} catch (error) {
					settle(() => reject(error));
				}
			});
		},

		async destroy(handle) {
			if (!handle) return;
			await new Promise((resolve) => {
				let done = false;
				const finish = () => {
					if (done) return;
					done = true;
					clearTimeout(timer);
					resolve();
				};
				const timer = setTimeout(finish, destroyTimeoutMs);
				try {
					handle.once?.("close", finish);
					handle.quit?.();
				} catch {
					finish();
				}
			});
		},
	};
}

/** Cross-platform tray adapter. `create` is asynchronous and must be awaited. */
export const systemTray = createSystemTrayAdapter();

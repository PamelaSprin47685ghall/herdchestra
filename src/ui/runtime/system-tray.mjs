// Cross-platform system tray adapter backed by `@trayjs/trayjs`.
// Uses precompiled per-platform binaries installed via optionalDependencies
// (no swift/Xcode CLT, python3+gi, or PowerShell runtime required).
// Dynamically imported so missing binaries or headless copies degrade gracefully.

import { setTimeout as sleep } from "node:timers/promises";
import { readTrayTheme } from "./tray-theme.mjs";
import { fileURLToPath } from "node:url";
import { ensureDisplayEnv } from "./display-env.mjs";

function iconPath(name) {
	return fileURLToPath(new URL(`../../../resources/tray/tray-icon${name}`, import.meta.url));
}

function colorIcon(suffix) {
	return { png: iconPath(`${suffix}-44.png`), ico: iconPath(`${suffix}.ico`) };
}

const ICONS = {
	auto: colorIcon(""),
	light: colorIcon("-light"),
	dark: colorIcon("-dark"),
};
const MAC_ICON = { ...ICONS.auto, png: iconPath("-template.png") };

const STARTUP_TIMEOUT_MS = 3_000;
const DESTROY_TIMEOUT_MS = 1_500;
const OPEN_MENU_ID = "open";
const QUIT_MENU_ID = "quit";
const CLOUD_ON = "cloud-on";
const CLOUD_OFF = "cloud-off";
const LAN_ON = "lan-on";
const LAN_OFF = "lan-off";

// One sequential loop per live tray. Never rebuild the menu on a theme change.
async function followTheme(tray, current, read, signal, interval) {
	while (!signal.aborted) {
		await sleep(interval, undefined, { signal, ref: false });
		try {
			const next = ICONS[await read(signal)];
			if (!signal.aborted && next && next !== current) {
				tray.setIcon(next);
				current = next;
			}
		} catch {
			// Keep the last icon on transient desktop errors and retry next time.
		}
	}
}

function buildMenuItems(tooltip, includeQuit, cloud, lan) {
	const items = [{ id: OPEN_MENU_ID, title: tooltip || "打开 Herdchestra Web" }];
	if (lan) {
		if (lan.enabled && lan.urls?.length) {
			items.push({ id: "lan-status", title: `局域网已开启 · ${lan.urls[0]}`, enabled: false });
		}
		items.push(lan.enabled ? { id: LAN_OFF, title: "关闭局域网并撤销 PIN" } : { id: LAN_ON, title: "开启局域网" });
	}
	if (cloud) {
		const { enabled, state, message, url } = cloud;
		const status = {
			connecting: "正在上云…",
			reconnecting: "云连接已断开，正在重连…",
			online: `用 /web wan 或本机设置扫码登录 · ${url}`,
			error: message || "上云失败，请检查云服务配置",
		}[state];
		if (status) items.push({ id: "cloud-status", title: status, enabled: false });
		items.push(enabled ? { id: CLOUD_OFF, title: "关闭上云并撤销 PIN" } : { id: CLOUD_ON, title: "一键上云" });
	}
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
	icon,
	platform = process.platform,
	readTheme = readTrayTheme,
	themeIntervalMs = 5000,
	startupTimeoutMs = STARTUP_TIMEOUT_MS,
	destroyTimeoutMs = DESTROY_TIMEOUT_MS,
} = {}) {
	const follow = !icon && (platform === "win32" || platform === "linux");
	const read = async (signal) => readTheme(platform, signal);
	const watchers = new WeakMap();
	return {
		// onClose reports a tray that exits after it was ready, e.g. a crash or a panel restart.
		async create({ tooltip = "Herdchestra Web", onClick, onQuit, cloud, onCloud, lan, onLan, onClose } = {}) {
			const Tray = await loadTray();
			const initial = follow ? ICONS[await read().catch(() => undefined)] : undefined;
			const selected = icon ?? initial ?? (platform === "darwin" ? MAC_ICON : ICONS.auto);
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
						icon: selected,
						tooltip,
						onClicked: (id) => {
							if (id === OPEN_MENU_ID) onClick?.();
							else if (id === QUIT_MENU_ID) onQuit?.();
							else if (id === CLOUD_ON || id === CLOUD_OFF) onCloud?.(id === CLOUD_ON);
							else if (id === LAN_ON || id === LAN_OFF) onLan?.(id === LAN_ON);
						},
					});
					tray.once("ready", () => {
						settle(() => {
							const controller = new AbortController();
							watchers.set(tray, controller);
							let lastMenu;
							function refresh() {
								if (controller.signal.aborted) return;
								const items = buildMenuItems(tooltip, typeof onQuit === "function", cloud?.snapshot(), lan?.snapshot?.());
								// Some Linux panels cache menu IDs. Rebuild only when the visible items change.
								const key = JSON.stringify(items);
								if (key === lastMenu) return;
								try {
									tray.setMenu?.(items);
									lastMenu = key;
								} catch {
									// Keep the icon alive when the desktop rejects the update.
								}
							}
							refresh();
							if (cloud) controller.signal.addEventListener("abort", cloud.subscribe(refresh), { once: true });
							if (lan?.subscribe) controller.signal.addEventListener("abort", lan.subscribe(refresh), { once: true });
							if (follow && typeof tray.setIcon === "function") {
								void followTheme(tray, selected, read, controller.signal, themeIntervalMs).catch(() => {
									// Closing the tray aborts the pending sleep.
								});
							}
							resolve(tray);
						});
					});
					tray.once("close", (code) => {
						watchers.get(tray)?.abort();
						if (settled) onClose?.(code);
						else settle(() => reject(new Error(`System tray exited (code=${code ?? "unknown"})`)));
					});
				} catch (error) {
					settle(() => reject(error));
				}
			});
		},

		async destroy(handle) {
			if (!handle) return;
			watchers.get(handle)?.abort();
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

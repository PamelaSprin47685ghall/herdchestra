import { describe, expect, test } from "bun:test";
import { EventEmitter, once } from "node:events";
import { basename } from "node:path";
import { readTrayTheme } from "../../src/ui/runtime/tray-theme.mjs";
import { createSystemTrayAdapter } from "../../src/ui/runtime/system-tray.mjs";
import { createManagerTray } from "../../src/ui/runtime/manager-tray.mjs";

class FakeTray extends EventEmitter {
	constructor(options) {
		super();
		this.options = options;
		this.menus = [];
		this.quitCalls = 0;
		queueMicrotask(() => this.emit("ready"));
	}

	setMenu(items) {
		this.menus.push(items);
	}

	quit() {
		this.quitCalls += 1;
		queueMicrotask(() => this.emit("close", 0));
	}
}

describe("ui/runtime/system-tray (@trayjs/trayjs adapter)", () => {
	test("starts, registers open menu, triggers onClick, and destroys cleanly", async () => {
		let opened = 0;
		let instance = null;
		const adapter = createSystemTrayAdapter({
			loadTray: async () =>
				class extends FakeTray {
					constructor(options) {
						super(options);
						instance = this;
					}
				},
			icon: { png: "/tmp/icon.png", ico: "/tmp/icon.ico" },
		});

		const handle = await adapter.create({
			tooltip: "Herdchestra Web",
			onClick: () => {
				opened += 1;
			},
		});
		expect(handle).toBe(instance);
		expect(instance.menus[0]).toEqual([{ id: "open", title: "Herdchestra Web" }]);
		// Do not register onMenuRequested: @trayjs/trayjs responds by calling
		// setMenu on every menu open, rebuilding dbusmenu item IDs and breaking
		// clicks on Linux panels that cached the previous layout.
		expect(instance.options.onMenuRequested).toBeUndefined();
		expect(instance.menus).toHaveLength(1);

		instance.options.onClicked("other");
		expect(opened).toBe(0);
		instance.options.onClicked("open");
		expect(opened).toBe(1);

		await adapter.destroy(handle);
		expect(instance.quitCalls).toBe(1);
	});

	test("opens only the local origin and keeps quit separate", async () => {
		const opened = [];
		const errors = [];
		let quitCalls = 0;
		let instance = null;
		const adapter = createSystemTrayAdapter({
			loadTray: async () =>
				class extends FakeTray {
					constructor(options) {
						super(options);
						instance = this;
					}
				},
			icon: { png: "/tmp/icon.png", ico: "/tmp/icon.ico" },
		});

		const tray = createManagerTray({
			url: "http://127.0.0.1:37421/legacy/?token=secret-tok#old",
			adapter,
			diagnostics: { record: (label, error) => errors.push([label, error.message]) },
			openUrl: url => {
				opened.push(url);
				throw new Error("open failed: /?token=secret-tok");
			},
			onQuit: async () => {
				quitCalls += 1;
			},
		});
		await tray.start();
		expect(instance.menus[0]).toEqual([
			{ id: "open", title: "Herdchestra Web" },
			{ id: "quit", title: "退出 Herdchestra" },
		]);
		instance.options.onClicked("quit");
		expect(quitCalls).toBe(1);
		expect(opened).toEqual([]);
		instance.options.onClicked("open");
		await new Promise(resolve => setImmediate(resolve));
		expect(opened).toEqual(["http://127.0.0.1:37421/"]);
		expect(errors).toEqual([["tray-open", "open failed: /?token=[redacted]"]]);
		await tray.stop();
	});

	test("cloud menu follows the live PIN, revokes it on close, and stops watching on teardown", async () => {
		let instance;
		const adapter = createSystemTrayAdapter({
			platform: "darwin",
			loadTray: async () => class extends FakeTray {
				constructor(options) { super(options); instance = this; }
			},
		});
		let snapshot = { enabled: false, state: "off" };
		const watchers = new Set();
		function publish(value) {
			snapshot = value;
			for (const fn of watchers) fn();
		}
		const changes = [];
		const tray = createManagerTray({
			url: "http://127.0.0.1:37421", adapter,
			cloud: {
				snapshot: () => snapshot,
				subscribe(fn) { watchers.add(fn); return () => watchers.delete(fn); },
				setEnabled(enabled) {
					changes.push(enabled);
					publish({ enabled, state: enabled ? "connecting" : "off" });
				},
			},
		});
		await tray.start();
		const menu = () => instance.menus.at(-1);
		const click = title => instance.options.onClicked(menu().find(item => item.title.includes(title)).id);
		click("一键上云");
		expect(menu()[1].title).toContain("正在上云");
		const url = "https://123456789.herd.kw92.cyou";
		for (const [state, expected] of [["online", url], ["reconnecting", "正在重连"], ["error", "无法连接"]]) {
			publish({ enabled: true, state, url: state === "online" ? url : undefined, message: state === "error" ? expected : undefined });
			expect(menu()[1].title).toContain(expected);
			expect(JSON.stringify(menu()).includes(url)).toBe(state === "online");
			const before = instance.menus.length;
			publish({ ...snapshot });
			expect(instance.menus).toHaveLength(before);
		}
		publish({ enabled: true, state: "online", url });
		click("关闭上云");
		expect(changes).toEqual([true, false]);
		expect(menu().map(item => item.title)).toEqual(["Herdchestra Web", "一键上云"]);
		await tray.stop();
		expect(watchers.size).toBe(0);
		click("一键上云");
		expect(changes).toEqual([true, false]);
	});

	test("surfaces missing @trayjs/trayjs cleanly without crashing createManagerTray", async () => {
		const recorded = [];
		const adapter = createSystemTrayAdapter({
			loadTray: async () => {
				throw new Error("Cannot find package '@trayjs/trayjs'");
			},
		});
		const tray = createManagerTray({
			url: "http://127.0.0.1:37421",
			adapter,
			diagnostics: { record: (label, err) => recorded.push({ label, message: err.message }) },
		});
		await tray.start();
		expect(tray.visible).toBe(false);
		expect(recorded).toHaveLength(1);
		expect(recorded[0].label).toBe("tray-start");
		expect(recorded[0].message).toContain("@trayjs/trayjs");
	});

	test("restarts a tray that exits or fails to start, until stop()", async () => {
		const instances = [];
		let failNext = 1;
		const recorded = [];
		const adapter = createSystemTrayAdapter({
			loadTray: async () => {
				if (failNext-- > 0) throw new Error("no display yet");
				return class extends FakeTray {
					constructor(options) { super(options); instances.push(this); }
				};
			},
			icon: { png: "/tmp/icon.png", ico: "/tmp/icon.ico" },
		});
		const tray = createManagerTray({
			url: "http://127.0.0.1:37421", adapter, retryDelaysMs: [10],
			diagnostics: { record: (label) => recorded.push(label) },
		});
		const settle = () => new Promise(resolve => setTimeout(resolve, 40));
		await tray.start();
		expect(tray.visible).toBe(false);
		await settle();
		expect(tray.visible).toBe(true);
		expect(instances).toHaveLength(1);
		// The tray binary dies on its own, e.g. after a panel restart.
		instances[0].emit("close", 1);
		expect(tray.visible).toBe(false);
		await settle();
		expect(tray.visible).toBe(true);
		expect(instances).toHaveLength(2);
		expect(recorded).toEqual(["tray-start", "tray-exit"]);
		// An exit during stop() is intentional and never restarts the tray.
		await tray.stop();
		await settle();
		expect(instances).toHaveLength(2);
		expect(instances[1].quitCalls).toBe(1);
		expect(tray.visible).toBe(false);
	});

	test("times out if tray never emits ready", async () => {
		let quitCalls = 0;
		class SilentTray extends EventEmitter {
			quit() {
				quitCalls += 1;
			}
		}
		const adapter = createSystemTrayAdapter({
			loadTray: async () => SilentTray,
			startupTimeoutMs: 50,
		});
		await expect(adapter.create({ tooltip: "Herdchestra Web" })).rejects.toThrow(
			"System tray startup timed out",
		);
		expect(quitCalls).toBe(1);
	});
});

describe("tray theme detection", () => {
	test("Windows reads the taskbar preference, independently of application colors", async () => {
		for (const [value, expected] of [["0x0", "dark"], ["0x1", "light"], ["0x2", undefined]]) {
			const theme = await readTrayTheme("win32", undefined, async (file, args) => {
				expect(file).toEndWith("\\System32\\reg.exe");
				expect(args[0]).toBe("query");
				expect(args.at(-1)).toBe("SystemUsesLightTheme");
				return `AppsUseLightTheme REG_DWORD 0x1\r\n    SystemUsesLightTheme    REG_DWORD    ${value}\r\n`;
			});
			expect(theme).toBe(expected);
		}
	});

	test("Linux prefers portal colors, falls back to GNOME and handles no preference", async () => {
		for (const [portal, setting, expected] of [
			["(<<uint32 1>>,)", "'prefer-light'", "dark"],
			["(<uint32 2>,)", "'prefer-dark'", "light"],
			["(<<uint32 0>>,)", "'prefer-dark'", "dark"],
			["", "'prefer-light'", "light"],
			["(<<uint32 0>>,)", "'default'", "auto"],
			["", "", undefined],
		]) {
			const result = await readTrayTheme("linux", undefined, async (file) => file === "gdbus" ? portal : setting);
			expect(result).toBe(expected);
		}
	});
});

class ThemedTray extends FakeTray {
	updates = [];
	setIcon(icon) {
		this.updates.push(icon);
		this.emit("updated");
	}
}

describe("live tray icons", () => {
	for (const platform of ["linux", "win32"]) {
		test(`${platform} switches only on changes, without rebuilding the menu`, async () => {
			const themes = ["light", "light", "dark", undefined, "dark", "light"];
			const adapter = createSystemTrayAdapter({
				platform,
				loadTray: async () => ThemedTray,
				readTheme: async () => themes.shift(),
				themeIntervalMs: 5,
			});
			const handle = await adapter.create();
			try {
				const file = (icon) => basename(platform === "linux" ? icon.png : icon.ico);
				const suffix = platform === "linux" ? "-44.png" : ".ico";
				expect(file(handle.options.icon)).toBe("tray-icon-light" + suffix);
				await once(handle, "updated");
				await once(handle, "updated");
				expect(handle.updates.map(file)).toEqual(["tray-icon-dark" + suffix, "tray-icon-light" + suffix]);
				expect(handle.menus).toHaveLength(1);
			} finally {
				await adapter.destroy(handle);
			}
		});
	}

	test("a failed initial read uses the transparent fallback and a late result cannot update a closed tray", async () => {
		for (const closedByHost of [false, true]) {
			const pending = Promise.withResolvers();
			const started = Promise.withResolvers();
			let calls = 0;
			const adapter = createSystemTrayAdapter({
				platform: "linux",
				loadTray: async () => ThemedTray,
				readTheme: async (_, signal) => {
					if (++calls === 1) throw new Error("desktop unavailable");
					started.resolve(signal);
					return pending.promise;
				},
				themeIntervalMs: 5,
			});
			const handle = await adapter.create();
			expect(basename(handle.options.icon.png)).toBe("tray-icon-44.png");
			const signal = await started.promise;
			if (closedByHost) handle.emit("close", 0);
			else await adapter.destroy(handle);
			expect(signal.aborted).toBe(true);
			pending.resolve("dark");
			await Bun.sleep(15);
			expect(handle.updates).toEqual([]);
			expect(calls).toBe(2);
		}
	});

	test("macOS and explicit icons never read the desktop theme", async () => {
		let reads = 0;
		for (const platform of ["darwin", "win32"]) {
			const icon = platform === "darwin" ? undefined : { png: "custom.png", ico: "custom.ico" };
			const adapter = createSystemTrayAdapter({
				platform, icon,
				loadTray: async () => ThemedTray,
				readTheme: async () => { reads++; return "light"; },
			});
			const handle = await adapter.create();
			expect(basename(handle.options.icon.png)).toBe(icon?.png ?? "tray-icon-template.png");
			await adapter.destroy(handle);
		}
		expect(reads).toBe(0);
	});
});

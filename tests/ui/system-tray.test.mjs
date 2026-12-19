import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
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

	test("adds quit menu item and triggers onQuit when provided", async () => {
		let opened = 0;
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
			url: "http://127.0.0.1:37421",
			token: "secret-tok",
			adapter,
			openUrl: async () => {
				opened += 1;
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
		expect(opened).toBe(0);
		await tray.stop();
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
			token: "secret-tok",
			adapter,
			diagnostics: { record: (label, err) => recorded.push({ label, message: err.message }) },
		});
		await tray.start();
		expect(tray.visible).toBe(false);
		expect(recorded).toHaveLength(1);
		expect(recorded[0].label).toBe("tray-start");
		expect(recorded[0].message).toContain("@trayjs/trayjs");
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

import { afterEach, describe, expect, test } from "bun:test";
import {
	discoverLinuxDisplay,
	displayEnvArgs,
	ensureDisplayEnv,
} from "../../src/ui/runtime/display-env.mjs";
import { buildNewLaunch } from "../../src/ui/runtime/session-catalog.mjs";

const originalDisplay = process.env.DISPLAY;
const originalWayland = process.env.WAYLAND_DISPLAY;

afterEach(() => {
	if (originalDisplay === undefined) delete process.env.DISPLAY;
	else process.env.DISPLAY = originalDisplay;
	if (originalWayland === undefined) delete process.env.WAYLAND_DISPLAY;
	else process.env.WAYLAND_DISPLAY = originalWayland;
});

describe("ui/runtime/display-env", () => {
	test("discovers a local X11 display socket when DISPLAY is absent", () => {
		expect(
			discoverLinuxDisplay({
				env: {},
				platform: "linux",
				exists: (path) => path === "/tmp/.X11-unix/X0",
			}),
		).toBe(":0");
		expect(
			discoverLinuxDisplay({
				env: {},
				platform: "linux",
				exists: (path) => path === "/tmp/.X11-unix/X3",
			}),
		).toBe(":3");
		expect(
			discoverLinuxDisplay({
				env: { DISPLAY: ":9" },
				platform: "linux",
				exists: () => true,
			}),
		).toBe(":9");
		expect(
			discoverLinuxDisplay({ env: {}, platform: "darwin", exists: () => true }),
		).toBeNull();
		expect(
			discoverLinuxDisplay({ env: {}, platform: "linux", exists: () => false }),
		).toBeNull();
	});

	test("ensureDisplayEnv fills missing display without overriding an existing one", () => {
		const env = {};
		ensureDisplayEnv(env, {
			platform: "linux",
			exists: (path) => path === "/tmp/.X11-unix/X0",
		});
		expect(env.DISPLAY).toBe(":0");

		const existing = { DISPLAY: ":2" };
		ensureDisplayEnv(existing, {
			platform: "linux",
			exists: () => true,
		});
		expect(existing.DISPLAY).toBe(":2");

		const wayland = { WAYLAND_DISPLAY: "wayland-0" };
		ensureDisplayEnv(wayland, {
			platform: "linux",
			exists: () => true,
		});
		expect(wayland.DISPLAY).toBeUndefined();
	});

	test("displayEnvArgs emits tmux -e flags for the desktop display and desktop name", () => {
		const args = displayEnvArgs(
			{ XDG_CURRENT_DESKTOP: "XFCE" },
			{ platform: "linux", exists: (path) => path === "/tmp/.X11-unix/X0" },
		);
		expect(args).toEqual(["-e", "DISPLAY=:0", "-e", "XDG_CURRENT_DESKTOP=XFCE"]);
		expect(
			displayEnvArgs({}, { platform: "linux", exists: () => false }),
		).toEqual([]);
	});

	test("tmux launch specs carry the current desktop display into new sessions", () => {
		process.env.DISPLAY = ":7";
		delete process.env.WAYLAND_DISPLAY;
		const spec = buildNewLaunch({ cwd: "/repo", ompPath: "/usr/bin/omp" });
		const flagIndex = spec.args.indexOf("-e");
		expect(flagIndex).toBeGreaterThan(-1);
		expect(spec.args).toContain("DISPLAY=:7");
	});
});

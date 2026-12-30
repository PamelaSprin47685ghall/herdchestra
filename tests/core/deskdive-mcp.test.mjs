import { describe, expect, test } from "bun:test";
import {
	DESKDIVE_MCP_SERVER_NAME,
	createDeskDiveMcpStation,
} from "../../src/host/deskdive-mcp-station.mjs";
import {
	createDeskDiveMcpController,
	isDeskDiveMountedOutput,
	resolveDeskDiveBinary,
} from "../../src/host/deskdive-mcp-ticket.mjs";

describe("deskdive-mcp-station", () => {
	test("exports deskdive server name and returns frozen initial state", () => {
		expect(DESKDIVE_MCP_SERVER_NAME).toBe("deskdive");
		const st = createDeskDiveMcpStation();
		const snap = st.getState({});
		expect(Object.isFrozen(snap)).toBe(true);
		expect(snap).toEqual({
			state: "idle",
			epoch: 0,
			binaryPath: null,
			reason: null,
			skipped: false,
		});
	});

	test("lifecycle transitions: idle -> mounting -> mounted / unavailable / failed", () => {
		const cases = [
			{
				name: "mounted fresh",
				result: { ok: true, alreadyMounted: false, binaryPath: "/opt/deskdive" },
				expectedKind: "mounted",
				expectedState: { state: "mounted", epoch: 1, binaryPath: "/opt/deskdive", reason: null, skipped: false },
			},
			{
				name: "mounted alreadyMounted",
				result: { ok: true, alreadyMounted: true, binaryPath: "/usr/local/bin/deskdive" },
				expectedKind: "mounted",
				expectedState: { state: "mounted", epoch: 1, binaryPath: "/usr/local/bin/deskdive", reason: null, skipped: true },
			},
			{
				name: "unavailable explicit",
				result: { ok: false, reason: "unavailable" },
				expectedKind: "unavailable",
				expectedState: { state: "unavailable", epoch: 1, binaryPath: null, reason: "unavailable", skipped: false },
			},
			{
				name: "unavailable no-binary",
				result: { ok: false, reason: "no-binary" },
				expectedKind: "unavailable",
				expectedState: { state: "unavailable", epoch: 1, binaryPath: null, reason: "no-binary", skipped: false },
			},
			{
				name: "unavailable no-o2ctl",
				result: { ok: false, reason: "no-o2ctl" },
				expectedKind: "unavailable",
				expectedState: { state: "unavailable", epoch: 1, binaryPath: null, reason: "no-o2ctl", skipped: false },
			},
			{
				name: "failed with reason",
				result: { ok: false, reason: "exit-1" },
				expectedKind: "failed",
				expectedState: { state: "failed", epoch: 1, binaryPath: null, reason: "exit-1", skipped: false },
			},
			{
				name: "failed default reason",
				result: { ok: false },
				expectedKind: "failed",
				expectedState: { state: "failed", epoch: 1, binaryPath: null, reason: "mount-failed", skipped: false },
			},
		];

		for (const tc of cases) {
			const mgr = {};
			const calls = [];
			const st = createDeskDiveMcpStation({
				onMount: (_m, epoch, spec) => calls.push([epoch, spec]),
			});
			const started = st.ensureMounted(mgr, { binaryPath: null });
			expect(started, tc.name).toEqual({ started: true, state: "mounting", epoch: 1 });
			expect(calls, tc.name).toEqual([[1, { serverName: "deskdive", binaryPath: null }]]);
			const rec = st.reconcileMount(mgr, 1, tc.result);
			expect(rec.kind, tc.name).toBe(tc.expectedKind);
			expect(rec.epoch, tc.name).toBe(1);
			const snap = st.getState(mgr);
			expect(Object.isFrozen(snap), tc.name).toBe(true);
			expect(snap, tc.name).toEqual(tc.expectedState);
		}
	});

	test("prevents duplicate mount while mounting or mounted and ignores invalid mgr", () => {
		const mgr = {};
		const calls = [];
		const st = createDeskDiveMcpStation({
			onMount: (_m, epoch, spec) => calls.push([epoch, spec]),
		});
		const bad = st.ensureMounted(null);
		expect(bad.started).toBe(false);
		expect(st.ensureMounted(undefined).started).toBe(false);
		expect(st.ensureMounted("not-an-obj").started).toBe(false);
		expect(calls.length).toBe(0);

		const s1 = st.ensureMounted(mgr, { binaryPath: "/bin/deskdive" });
		expect(s1).toEqual({ started: true, state: "mounting", epoch: 1 });
		const s2 = st.ensureMounted(mgr, { binaryPath: "/bin/other" });
		expect(s2.started).toBe(false);
		expect(calls.length).toBe(1);

		st.reconcileMount(mgr, 1, { ok: true, alreadyMounted: false, binaryPath: "/bin/deskdive" });
		const s3 = st.ensureMounted(mgr);
		expect(s3.started).toBe(false);
		expect(calls.length).toBe(1);
		expect(st.getState(mgr).state).toBe("mounted");
	});

	test("allows retry after unavailable or failed and bumps epoch", () => {
		const mgr = {};
		const calls = [];
		const st = createDeskDiveMcpStation({
			onMount: (_m, epoch, spec) => calls.push([epoch, spec]),
		});
		const s1 = st.ensureMounted(mgr);
		expect(s1.epoch).toBe(1);
		st.reconcileMount(mgr, 1, { ok: false, reason: "no-binary" });
		expect(st.getState(mgr).state).toBe("unavailable");

		const s2 = st.ensureMounted(mgr, { binaryPath: "/new/deskdive" });
		expect(s2).toEqual({ started: true, state: "mounting", epoch: 2 });
		st.reconcileMount(mgr, 2, { ok: false, reason: "timeout" });
		expect(st.getState(mgr).state).toBe("failed");

		const s3 = st.ensureMounted(mgr, { binaryPath: "/new/deskdive" });
		expect(s3).toEqual({ started: true, state: "mounting", epoch: 3 });
		st.reconcileMount(mgr, 3, { ok: true, alreadyMounted: false, binaryPath: "/new/deskdive" });
		expect(st.getState(mgr)).toEqual({
			state: "mounted",
			epoch: 3,
			binaryPath: "/new/deskdive",
			reason: null,
			skipped: false,
		});
		expect(calls.length).toBe(3);
	});

	test("reconcileMount rejects missing mgr and stale epochs without mutating state", () => {
		const st = createDeskDiveMcpStation();
		expect(st.reconcileMount(null, 1, { ok: true })).toEqual({ kind: "missing" });
		expect(st.reconcileMount({}, 1, { ok: true })).toEqual({ kind: "missing" });

		const mgr = {};
		st.ensureMounted(mgr);
		st.reconcileMount(mgr, 1, { ok: false, reason: "no-binary" });
		st.ensureMounted(mgr, { binaryPath: "/bin/deskdive" });
		const stale = st.reconcileMount(mgr, 1, { ok: true, binaryPath: "/stale" });
		expect(stale).toEqual({ kind: "stale", epoch: 2 });
		expect(st.getState(mgr).state).toBe("mounting");
		expect(st.getState(mgr).binaryPath).toBe(null);
	});

	test("ensureMounted is a no-op when opts.enabled === false", () => {
		const mgr = {};
		const calls = [];
		const st = createDeskDiveMcpStation({
			onMount: (_m, epoch) => calls.push(epoch),
		});
		const res = st.ensureMounted(mgr, { enabled: false });
		expect(res).toEqual({ started: false, state: "idle", epoch: 0, disabled: true });
		expect(calls).toEqual([]);
		expect(st.getState(mgr).state).toBe("idle");
	});

	test("shutdownSession resets state, bumps epoch, disposes, and rejects prior epoch", () => {
		const mgr = {};
		const disposed = [];
		const st = createDeskDiveMcpStation({
			onDispose: (_m, epoch) => disposed.push(epoch),
		});
		const s1 = st.ensureMounted(mgr);
		st.shutdownSession(mgr);
		const after = st.getState(mgr);
		expect(after.state).toBe("idle");
		expect(after.epoch).toBeGreaterThan(s1.epoch);
		expect(disposed).toEqual([after.epoch]);
		expect(st.reconcileMount(mgr, s1.epoch, { ok: true, binaryPath: "/late" })).toEqual({
			kind: "stale",
			epoch: after.epoch,
		});
	});
});

describe("deskdive-mcp-ticket", () => {
	test("resolveDeskDiveBinary obeys priority order, win32 .exe, and returns null if absent", () => {
		const repoRoot = "/repo";
		const homeDir = "/home/u";
		const env = {
			DESKDIVE_BIN: "/env/deskdive",
			PATH: "/path-a:/path-b",
		};
		const ordered = [
			"/explicit/deskdive",
			"/env/deskdive",
			"/repo/vendor/DeskDive/target/release/deskdive",
			"/path-a/deskdive",
			"/home/u/.local/bin/deskdive",
			"/home/u/.cargo/bin/deskdive",
		];

		for (let i = 0; i < ordered.length; i += 1) {
			const available = new Set(ordered.slice(i));
			const found = resolveDeskDiveBinary({
				binaryPath: i === 0 ? ordered[0] : undefined,
				env: i <= 1 ? env : { PATH: env.PATH },
				repoRoot,
				homeDir,
				platform: "linux",
				existsFn: (p) => available.has(p),
			});
			expect(found).toBe(ordered[i]);
		}

		expect(
			resolveDeskDiveBinary({
				env: { PATH: "/empty" },
				repoRoot,
				homeDir,
				platform: "linux",
				existsFn: () => false,
			}),
		).toBe(null);

		const winFound = resolveDeskDiveBinary({
			repoRoot: "/repo",
			homeDir: "/home/u",
			env: { PATH: "" },
			platform: "win32",
			existsFn: (p) => p.endsWith("deskdive.exe") && p.includes(".cargo"),
		});
		expect(winFound?.endsWith("deskdive.exe")).toBe(true);
	});

	test("isDeskDiveMountedOutput handles exact token and negative edge cases", () => {
		expect(isDeskDiveMountedOutput("")).toBe(false);
		expect(isDeskDiveMountedOutput(null)).toBe(false);
		expect(isDeskDiveMountedOutput("No MCP servers\n")).toBe(false);
		expect(isDeskDiveMountedOutput("my-deskdive   connected\n")).toBe(false);
		expect(isDeskDiveMountedOutput("deskdive-helper   connected\n")).toBe(false);
		expect(isDeskDiveMountedOutput("deskdive2   connected\n")).toBe(false);
		expect(isDeskDiveMountedOutput("deskdive\n")).toBe(true);
		expect(isDeskDiveMountedOutput("deskdive   connected\n")).toBe(true);
		expect(isDeskDiveMountedOutput("  deskdive\tstdio\n")).toBe(true);
		expect(isDeskDiveMountedOutput("other\tconnected\ndeskdive\tconnected\n")).toBe(true);
	});

	test("controller skips mount when already mounted", async () => {
		const calls = [];
		const reports = [];
		const ctrl = createDeskDiveMcpController({
			existsFn: (p) => p === "/bin/deskdive",
			execFn: async (cmd, args) => {
				calls.push([cmd, args]);
				return { stdout: "deskdive   connected\n", stderr: "" };
			},
		});
		await ctrl.mount({}, 1, { serverName: "deskdive", binaryPath: "/bin/deskdive" }, (epoch, res) => {
			reports.push([epoch, res]);
		});
		expect(calls).toEqual([["o2ctl", ["mcp", "list"]]]);
		expect(reports).toEqual([[1, { ok: true, alreadyMounted: true, binaryPath: "/bin/deskdive" }]]);
	});

	test("controller mounts with exact args when missing", async () => {
		const calls = [];
		const reports = [];
		const ctrl = createDeskDiveMcpController({
			existsFn: (p) => p === "/opt/deskdive",
			execFn: async (cmd, args) => {
				calls.push([cmd, args]);
				if (args[1] === "list") return { stdout: "No MCP servers\n", stderr: "" };
				return { stdout: "Mounted deskdive\n", stderr: "" };
			},
		});
		await ctrl.mount({}, 2, { serverName: "deskdive", binaryPath: "/opt/deskdive" }, (epoch, res) => {
			reports.push([epoch, res]);
		});
		expect(calls).toEqual([
			["o2ctl", ["mcp", "list"]],
			["o2ctl", ["mcp", "mount", "deskdive", "--", "/opt/deskdive", "mcp"]],
		]);
		expect(reports).toEqual([[2, { ok: true, alreadyMounted: false, binaryPath: "/opt/deskdive" }]]);
	});

	test("controller reports no-binary, no-o2ctl, and mount-failed without throwing", async () => {
		const noBinCalls = [];
		const noBinReports = [];
		const ctrlNoBin = createDeskDiveMcpController({
			existsFn: () => false,
			env: { PATH: "" },
			execFn: async (cmd, args) => {
				noBinCalls.push([cmd, args]);
				return { stdout: "", stderr: "" };
			},
		});
		await ctrlNoBin.mount({}, 1, { serverName: "deskdive", binaryPath: null }, (epoch, res) => {
			noBinReports.push([epoch, res]);
		});
		expect(noBinCalls.length).toBe(0);
		expect(noBinReports).toEqual([[1, { ok: false, reason: "no-binary" }]]);

		const noO2Reports = [];
		const ctrlNoO2 = createDeskDiveMcpController({
			existsFn: (p) => p === "/bin/deskdive",
			execFn: async () => {
				const err = new Error("spawn o2ctl ENOENT");
				err.code = "ENOENT";
				throw err;
			},
		});
		await ctrlNoO2.mount({}, 2, { serverName: "deskdive", binaryPath: "/bin/deskdive" }, (epoch, res) => {
			noO2Reports.push([epoch, res]);
		});
		expect(noO2Reports).toEqual([[2, { ok: false, reason: "no-o2ctl" }]]);

		const failReports = [];
		const ctrlFail = createDeskDiveMcpController({
			existsFn: (p) => p === "/bin/deskdive",
			execFn: async (_cmd, args) => {
				if (args[1] === "list") return { stdout: "No MCP servers\n", stderr: "" };
				throw new Error("boom");
			},
		});
		await ctrlFail.mount({}, 3, { serverName: "deskdive", binaryPath: "/bin/deskdive" }, (epoch, res) => {
			failReports.push([epoch, res]);
		});
		expect(failReports.length).toBe(1);
		expect(failReports[0][0]).toBe(3);
		expect(failReports[0][1].ok).toBe(false);
		expect(typeof failReports[0][1].reason).toBe("string");
		expect(failReports[0][1].reason.length).toBeGreaterThan(0);
		expect(() => ctrlFail.dispose({})).not.toThrow();
	});
});

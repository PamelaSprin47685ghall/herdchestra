import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ensureDeskDiveBinary,
	getDefaultDeskDiveCachePath,
	parseSha256Sums,
	resolveDeskDiveTarget,
} from "../../src/host/deskdive-release.mjs";

const tempDirs = [];

function makeTempDir(prefix = "deskdive-release-test-") {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function sha256Hex(buf) {
	return createHash("sha256").update(buf).digest("hex");
}

function makeNestedTarGz(workDir, { nestedDir = "deskdive-v0.5.2-nested", binaryName = "deskdive", body = "#!/bin/sh\necho ok\n", mode = 0o644 } = {}) {
	const stageDir = join(workDir, "stage");
	const innerDir = join(stageDir, nestedDir);
	mkdirSync(innerDir, { recursive: true });
	const binFile = join(innerDir, binaryName);
	writeFileSync(binFile, body, "utf8");
	chmodSync(binFile, mode);
	const archivePath = join(workDir, "archive.tar.gz");
	execFileSync("tar", ["-czf", archivePath, "-C", stageDir, nestedDir]);
	const bytes = readFileSync(archivePath);
	return { bytes, sha256: sha256Hex(bytes), body };
}

function makeMockFetch({ sumsText, archiveBytes, sumsStatus = 200, archiveStatus = 200 }) {
	const calls = [];
	const fetchFn = async (url) => {
		const u = String(url);
		calls.push(u);
		if (u.endsWith("/SHA256SUMS") || u.endsWith("SHA256SUMS")) {
			return new Response(sumsStatus === 200 ? sumsText : "error", {
				status: sumsStatus,
				statusText: sumsStatus === 200 ? "OK" : "Internal Server Error",
			});
		}
		return new Response(archiveStatus === 200 ? archiveBytes : "not found", {
			status: archiveStatus,
			statusText: archiveStatus === 200 ? "OK" : "Not Found",
		});
	};
	return { fetchFn, calls };
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {}
	}
});

describe("resolveDeskDiveTarget", () => {
	const supportedCases = [
		{
			platform: "darwin",
			arch: "arm64",
			target: "aarch64-apple-darwin",
			asset: "deskdive-aarch64-apple-darwin.tar.gz",
			archiveFormat: "tar.gz",
			binaryName: "deskdive",
		},
		{
			platform: "darwin",
			arch: "x64",
			target: "x86_64-apple-darwin",
			asset: "deskdive-x86_64-apple-darwin.tar.gz",
			archiveFormat: "tar.gz",
			binaryName: "deskdive",
		},
		{
			platform: "linux",
			arch: "arm64",
			target: "aarch64-unknown-linux-gnu",
			asset: "deskdive-aarch64-unknown-linux-gnu.tar.gz",
			archiveFormat: "tar.gz",
			binaryName: "deskdive",
		},
		{
			platform: "linux",
			arch: "x64",
			target: "x86_64-unknown-linux-gnu",
			asset: "deskdive-x86_64-unknown-linux-gnu.tar.gz",
			archiveFormat: "tar.gz",
			binaryName: "deskdive",
		},
		{
			platform: "win32",
			arch: "x64",
			target: "x86_64-pc-windows-msvc",
			asset: "deskdive-x86_64-pc-windows-msvc.zip",
			archiveFormat: "zip",
			binaryName: "deskdive.exe",
		},
	];

	for (const row of supportedCases) {
		test(`maps ${row.platform}/${row.arch} -> ${row.asset}`, () => {
			const res = resolveDeskDiveTarget(row.platform, row.arch);
			expect(res).toBeTruthy();
			expect(res.target).toBe(row.target);
			expect(res.asset).toBe(row.asset);
			expect(res.archiveFormat).toBe(row.archiveFormat);
			expect(res.binaryName).toBe(row.binaryName);
		});
	}

	const unsupportedCases = [
		{ platform: "win32", arch: "arm64", label: "unsupported win32/arm64" },
		{ platform: "freebsd", arch: "x64", label: "unknown OS freebsd/x64" },
		{ platform: "linux", arch: "ia32", label: "unsupported linux/ia32" },
	];

	for (const row of unsupportedCases) {
		test(`throws on ${row.label}`, () => {
			expect(() => resolveDeskDiveTarget(row.platform, row.arch)).toThrow();
		});
	}
});

describe("parseSha256Sums", () => {
	const sampleHash = "7d0dbf0ce487d5c3bfec9e60d16b667a182611da053cceac690e192612a143ab";
	const otherHash = "39b7b4b2f4fc6ee54da388e56c8c6b6402d407b6d9d515e7a324ca4485aea660";
	const asset = "deskdive-x86_64-unknown-linux-gnu.tar.gz";

	const cases = [
		{
			name: "valid GNU two-space format",
			text: `${otherHash}  deskdive-aarch64-apple-darwin.tar.gz\n${sampleHash}  ${asset}\n`,
			expected: sampleHash,
		},
		{
			name: "valid CRLF line endings with unrelated lines",
			text: `# comment\r\n${otherHash}  other.tar.gz\r\n\r\n${sampleHash}  ${asset}\r\n`,
			expected: sampleHash,
		},
		{
			name: "missing requested asset returns null or throws",
			text: `${otherHash}  deskdive-aarch64-apple-darwin.tar.gz\n`,
			expected: null,
			allowThrow: true,
		},
		{
			name: "malformed hex digest rejected",
			text: `not-a-valid-sha256  ${asset}\n`,
			expected: null,
			allowThrow: true,
		},
		{
			name: "short hex digest rejected",
			text: `abcd1234  ${asset}\n`,
			expected: null,
			allowThrow: true,
		},
		{
			name: "empty text rejected",
			text: "",
			expected: null,
			allowThrow: true,
		},
	];

	for (const row of cases) {
		test(row.name, () => {
			if (row.expected !== null) {
				expect(parseSha256Sums(row.text, asset)).toBe(row.expected);
				return;
			}
			let result;
			let threw = false;
			try {
				result = parseSha256Sums(row.text, asset);
			} catch {
				threw = true;
			}
			expect(threw || result === null || result === undefined).toBe(true);
		});
	}
});

describe("getDefaultDeskDiveCachePath", () => {
	test("returns an absolute path mentioning deskdive", () => {
		const cachePath = getDefaultDeskDiveCachePath({ platform: "linux", arch: "x64" });
		expect(typeof cachePath).toBe("string");
		expect(cachePath.length).toBeGreaterThan(0);
		expect(cachePath.toLowerCase()).toContain("deskdive");
	});
});

describe("ensureDeskDiveBinary", () => {
	const matrix = [
		{
			name: "explicit binary override skips fetch",
			setup(dir) {
				const override = join(dir, "custom-deskdive");
				writeFileSync(override, "#!/bin/sh\nexit 0\n", "utf8");
				chmodSync(override, 0o755);
				return { override, cacheDir: join(dir, "cache") };
			},
			async run(ctx) {
				const { fetchFn, calls } = makeMockFetch({ sumsText: "", archiveBytes: new Uint8Array() });
				const resolved = await ensureDeskDiveBinary({
					binary: ctx.override,
					cacheDir: ctx.cacheDir,
					platform: "linux",
					arch: "x64",
					fetchFn,
				});
				expect(resolved).toBe(ctx.override);
				expect(calls.length).toBe(0);
			},
		},
		{
			name: "cached existing binary skips fetch",
			setup(dir) {
				const cacheDir = join(dir, "cache");
				mkdirSync(cacheDir, { recursive: true });
				const target = resolveDeskDiveTarget("linux", "x64");
				const cachedBin = join(cacheDir, target.binaryName);
				writeFileSync(cachedBin, "#!/bin/sh\nexit 0\n", "utf8");
				chmodSync(cachedBin, 0o755);
				return { cacheDir, cachedBin };
			},
			async run(ctx) {
				const { fetchFn, calls } = makeMockFetch({ sumsText: "", archiveBytes: new Uint8Array() });
				const resolved = await ensureDeskDiveBinary({
					cacheDir: ctx.cacheDir,
					cachePath: ctx.cachedBin,
					platform: "linux",
					arch: "x64",
					fetchFn,
				});
				expect(resolved).toBe(ctx.cachedBin);
				expect(calls.length).toBe(0);
			},
		},
		{
			name: "valid nested tar.gz with matching SHA256 extracts, chmods 0o755, and cleans temp dir",
			setup(dir) {
				const target = resolveDeskDiveTarget("linux", "x64");
				const cacheDir = join(dir, "cache");
				const archiveWork = join(dir, "pkg");
				mkdirSync(archiveWork, { recursive: true });
				const pkg = makeNestedTarGz(archiveWork, {
					nestedDir: "deskdive-x86_64-unknown-linux-gnu",
					binaryName: target.binaryName,
					mode: 0o644,
				});
				const sumsText = `${pkg.sha256}  ${target.asset}\n`;
				return { target, cacheDir, pkg, sumsText };
			},
			async run(ctx) {
				const { fetchFn, calls } = makeMockFetch({
					sumsText: ctx.sumsText,
					archiveBytes: ctx.pkg.bytes,
				});
				const expectedBin = join(ctx.cacheDir, ctx.target.binaryName);
				const resolved = await ensureDeskDiveBinary({
					cacheDir: ctx.cacheDir,
					cachePath: expectedBin,
					platform: "linux",
					arch: "x64",
					fetchFn,
				});
				expect(resolved).toBe(expectedBin);
				expect(calls.length).toBe(2);
				expect(existsSync(resolved)).toBe(true);
				expect(readFileSync(resolved, "utf8")).toBe(ctx.pkg.body);
				if (process.platform !== "win32") {
					expect(statSync(resolved).mode & 0o777).toBe(0o755);
				}
				const entries = readdirSync(ctx.cacheDir);
				expect(entries).toEqual([ctx.target.binaryName]);
			},
		},
		{
			name: "SHA256 mismatch rejects and writes no target binary",
			setup(dir) {
				const target = resolveDeskDiveTarget("linux", "x64");
				const cacheDir = join(dir, "cache");
				const archiveWork = join(dir, "pkg");
				mkdirSync(archiveWork, { recursive: true });
				const pkg = makeNestedTarGz(archiveWork, { binaryName: target.binaryName });
				const badHash = "0".repeat(64);
				const sumsText = `${badHash}  ${target.asset}\n`;
				return { target, cacheDir, pkg, sumsText };
			},
			async run(ctx) {
				const { fetchFn } = makeMockFetch({
					sumsText: ctx.sumsText,
					archiveBytes: ctx.pkg.bytes,
				});
				const expectedBin = join(ctx.cacheDir, ctx.target.binaryName);
				await expect(
					ensureDeskDiveBinary({
						cacheDir: ctx.cacheDir,
						cachePath: expectedBin,
						platform: "linux",
						arch: "x64",
						fetchFn,
					}),
				).rejects.toThrow(/sha[- ]?256|checksum|mismatch/i);
				expect(existsSync(expectedBin)).toBe(false);
				if (existsSync(ctx.cacheDir)) {
					expect(readdirSync(ctx.cacheDir)).toEqual([]);
				}
			},
		},
		{
			name: "HTTP failure on SHA256SUMS rejects cleanly",
			setup(dir) {
				const target = resolveDeskDiveTarget("linux", "x64");
				const cacheDir = join(dir, "cache");
				return { target, cacheDir };
			},
			async run(ctx) {
				const { fetchFn } = makeMockFetch({
					sumsText: "",
					archiveBytes: new Uint8Array(),
					sumsStatus: 500,
				});
				const expectedBin = join(ctx.cacheDir, ctx.target.binaryName);
				await expect(
					ensureDeskDiveBinary({
						cacheDir: ctx.cacheDir,
						cachePath: expectedBin,
						platform: "linux",
						arch: "x64",
						fetchFn,
					}),
				).rejects.toThrow(/500|http|download|failed|sha256sums/i);
				expect(existsSync(expectedBin)).toBe(false);
			},
		},
		{
			name: "HTTP failure on archive rejects cleanly",
			setup(dir) {
				const target = resolveDeskDiveTarget("linux", "x64");
				const cacheDir = join(dir, "cache");
				const sumsText = `${"a".repeat(64)}  ${target.asset}\n`;
				return { target, cacheDir, sumsText };
			},
			async run(ctx) {
				const { fetchFn } = makeMockFetch({
					sumsText: ctx.sumsText,
					archiveBytes: new Uint8Array(),
					archiveStatus: 404,
				});
				const expectedBin = join(ctx.cacheDir, ctx.target.binaryName);
				await expect(
					ensureDeskDiveBinary({
						cacheDir: ctx.cacheDir,
						cachePath: expectedBin,
						platform: "linux",
						arch: "x64",
						fetchFn,
					}),
				).rejects.toThrow(/404|http|download|failed/i);
				expect(existsSync(expectedBin)).toBe(false);
			},
		},
	];

	for (const row of matrix) {
		test(row.name, async () => {
			const dir = makeTempDir();
			const ctx = row.setup(dir);
			await row.run(ctx);
		});
	}
});

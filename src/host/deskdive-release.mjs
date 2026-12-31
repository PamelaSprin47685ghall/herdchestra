// Automatic latest-release binary downloader and cache resolver for DeskDive.
// Fetches platform archives from GitHub Releases and verifies SHA256SUMS strictly.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, readdirSync, rmSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const DEFAULT_DESKDIVE_BASE_URL = "https://github.com/lymvista/DeskDive/releases/latest/download/";

const TARGET_MATRIX = {
	"darwin:arm64": {
		platform: "darwin",
		arch: "arm64",
		target: "aarch64-apple-darwin",
		asset: "deskdive-aarch64-apple-darwin.tar.gz",
		archiveFormat: "tar.gz",
		binaryName: "deskdive",
	},
	"darwin:x64": {
		platform: "darwin",
		arch: "x64",
		target: "x86_64-apple-darwin",
		asset: "deskdive-x86_64-apple-darwin.tar.gz",
		archiveFormat: "tar.gz",
		binaryName: "deskdive",
	},
	"linux:arm64": {
		platform: "linux",
		arch: "arm64",
		target: "aarch64-unknown-linux-gnu",
		asset: "deskdive-aarch64-unknown-linux-gnu.tar.gz",
		archiveFormat: "tar.gz",
		binaryName: "deskdive",
	},
	"linux:x64": {
		platform: "linux",
		arch: "x64",
		target: "x86_64-unknown-linux-gnu",
		asset: "deskdive-x86_64-unknown-linux-gnu.tar.gz",
		archiveFormat: "tar.gz",
		binaryName: "deskdive",
	},
	"win32:x64": {
		platform: "win32",
		arch: "x64",
		target: "x86_64-pc-windows-msvc",
		asset: "deskdive-x86_64-pc-windows-msvc.zip",
		archiveFormat: "zip",
		binaryName: "deskdive.exe",
	},
};

const inflightByPath = new Map();

export function resolveDeskDiveTarget(platform = process.platform, arch = process.arch) {
	const key = `${platform}:${arch}`;
	const entry = TARGET_MATRIX[key];
	if (!entry) {
		throw new Error(`Unsupported DeskDive platform/architecture: ${platform}/${arch}`);
	}
	return { ...entry };
}

export function parseSha256Sums(text, assetName) {
	if (typeof text !== "string" || typeof assetName !== "string" || !assetName) return null;
	const normalizedTarget = assetName.replace(/^\.\//, "");
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
		if (!match) continue;
		const hash = match[1].toLowerCase();
		const name = match[2].trim().replace(/^\.\//, "");
		if (name === normalizedTarget) return hash;
	}
	return null;
}

export function getDefaultDeskDiveCachePath(options = {}) {
	const platform = options.platform ?? process.platform;
	const arch = options.arch ?? process.arch;
	const env = options.env ?? process.env;
	const target = resolveDeskDiveTarget(platform, arch);

	if (options.cacheDir) {
		return join(options.cacheDir, target.binaryName);
	}

	let baseDir;
	if (platform === "win32") {
		baseDir = env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
	} else if (platform === "darwin") {
		baseDir = join(homedir(), "Library", "Caches");
	} else {
		baseDir = env.XDG_CACHE_HOME || join(homedir(), ".cache");
	}
	return join(baseDir, "herdchestra", "deskdive", target.binaryName);
}

function isExecutableFile(filePath, platform = process.platform) {
	try {
		const st = statSync(filePath);
		if (!st.isFile() || st.size === 0) return false;
		accessSync(filePath, platform === "win32" ? constants.F_OK : constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function findBinaryInDir(dir, binaryName) {
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return null;
	}
	for (const entry of entries) {
		const full = join(dir, entry.name);
		if (entry.isFile() && entry.name === binaryName) {
			return full;
		}
	}
	for (const entry of entries) {
		if (entry.isDirectory()) {
			const found = findBinaryInDir(join(dir, entry.name), binaryName);
			if (found) return found;
		}
	}
	return null;
}

async function extractArchive(archivePath, extractDir, archiveFormat) {
	if (archiveFormat === "tar.gz") {
		await execFileAsync("tar", ["-xzf", archivePath, "-C", extractDir]);
		return;
	}
	if (archiveFormat === "zip") {
		await execFileAsync("tar", ["-xf", archivePath, "-C", extractDir]);
		return;
	}
	throw new Error(`Unsupported DeskDive archive format: ${archiveFormat}`);
}

async function downloadAndInstall(options, target, targetPath) {
	const fetchFn = options.fetchFn ?? fetch;
	const rawBase = options.baseUrl ?? process.env.DESKDIVE_RELEASE_BASE_URL ?? DEFAULT_DESKDIVE_BASE_URL;
	const baseUrl = rawBase.endsWith("/") ? rawBase : `${rawBase}/`;
	const checksumUrl = new URL("SHA256SUMS", baseUrl).toString();
	const assetUrl = new URL(target.asset, baseUrl).toString();
	const platform = options.platform ?? process.platform;

	const sumsRes = await fetchFn(checksumUrl);
	if (!sumsRes?.ok) {
		throw new Error(`Failed to fetch DeskDive SHA256SUMS (${sumsRes?.status ?? "no response"}): ${checksumUrl}`);
	}
	const sumsText = await sumsRes.text();
	const expectedSha = parseSha256Sums(sumsText, target.asset);
	if (!expectedSha) {
		throw new Error(`No SHA-256 entry found for ${target.asset} in SHA256SUMS`);
	}

	const assetRes = await fetchFn(assetUrl);
	if (!assetRes?.ok) {
		throw new Error(`Failed to download DeskDive release ${target.asset} (${assetRes?.status ?? "no response"}): ${assetUrl}`);
	}
	const archiveBuf = Buffer.from(await assetRes.arrayBuffer());
	const actualSha = createHash("sha256").update(archiveBuf).digest("hex").toLowerCase();
	if (actualSha !== expectedSha) {
		throw new Error(`DeskDive SHA-256 mismatch for ${target.asset}: expected${expectedSha}, got ${actualSha}`);
	}

	const tempDir = await mkdtemp(join(tmpdir(), "herdchestra-deskdive-"));
	const cacheDir = dirname(targetPath);
	const stagedPath = join(cacheDir, `.${target.binaryName}.${process.pid}.${Date.now()}.tmp`);
	try {
		const archivePath = join(tempDir, target.asset);
		const extractDir = join(tempDir, "extract");
		await mkdir(extractDir, { recursive: true });
		await writeFile(archivePath, archiveBuf);
		await extractArchive(archivePath, extractDir, target.archiveFormat);

		const extractedBinary = findBinaryInDir(extractDir, target.binaryName);
		if (!extractedBinary) {
			throw new Error(`Extracted archive ${target.asset} did not contain${target.binaryName}`);
		}

		const binaryData = await readFile(extractedBinary);
		await mkdir(cacheDir, { recursive: true });
		await writeFile(stagedPath, binaryData);
		if (platform !== "win32") {
			await chmod(stagedPath, 0o755);
		}
		await rename(stagedPath, targetPath);
		return targetPath;
	} catch (err) {
		try { rmSync(stagedPath, { force: true }); } catch {}
		throw err;
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
}

export async function ensureDeskDiveBinary(options = {}) {
	const explicitBinary = options.binary ?? process.env.DESKDIVE_BIN;
	if (explicitBinary) {
		return explicitBinary;
	}

	const platform = options.platform ?? process.platform;
	const arch = options.arch ?? process.arch;
	const target = resolveDeskDiveTarget(platform, arch);
	const targetPath = options.targetPath ?? getDefaultDeskDiveCachePath(options);

	if (!options.forceDownload && isExecutableFile(targetPath, platform)) {
		return targetPath;
	}

	if (inflightByPath.has(targetPath)) {
		return inflightByPath.get(targetPath);
	}

	const promise = downloadAndInstall(options, target, targetPath).finally(() => {
		inflightByPath.delete(targetPath);
	});
	inflightByPath.set(targetPath, promise);
	return promise;
}

const isMain = (() => {
	try {
		const entry = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
		return Boolean(entry);
	} catch {
		return false;
	}
})();

if (isMain) {
	const forceDownload = process.argv.includes("--force");
	ensureDeskDiveBinary({ forceDownload })
		.then((binPath) => {
			process.stdout.write(`${binPath}\n`);
		})
		.catch((err) => {
			process.stderr.write(`${err?.message ?? err}\n`);
			process.exit(1);
		});
}

#!/usr/bin/env bun
// Deploy the release tarball to the shared directory with Bun only.
// Run as `bun scripts/deploy-shared.mjs` or `BUN_BE_BUN=1 omp scripts/deploy-shared.mjs`.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const targetArg = process.argv.find(a => a.startsWith("--target="));
const target = targetArg ? resolve(targetArg.slice(9)) : join(homedir(), "public", "herdchestra");
const skipBuild = process.argv.includes("--skip-build");
const dryRun = process.argv.includes("--dry-run");
// Reuse this runtime: plain Bun, or OMP's bundled Bun with BUN_BE_BUN=1.
const BUN = process.versions.bun ? process.execPath : "bun";
const env = { ...process.env, BUN_BE_BUN: "1" };
const run = (args, o = {}) => {
	const r = spawnSync(BUN, args, { cwd: ROOT, stdio: "inherit", env, ...o });
	if (r.error) throw r.error;
	if (r.status !== 0) throw new Error(`bun ${args.join(" ")} exited ${r.status}`);
	return r;
};
const tar = (args, cwd = ROOT) => {
	const r = spawnSync("tar", args, { cwd, stdio: "inherit" });
	if (r.error) throw r.error;
	if (r.status !== 0) throw new Error(`tar exited ${r.status}`);
};
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const stem = `${pkg.name}-${pkg.version}`;
if (!skipBuild) run(["run", "web:build"]);
const work = mkdtempSync(join(tmpdir(), "herd-pack-"));
try {
	// `bun pm pack` keeps patches/ from package.json#files, so bun applies them below.
	const res = run(["pm", "pack", "--destination", work, "--quiet"], { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });
	const archive = join(work, basename(res.stdout.trim().split("\n").at(-1)));
	const bytes = readFileSync(archive);
	const sha = createHash("sha256").update(bytes).digest("hex");
	if (dryRun) { console.log(JSON.stringify({ dryRun: true, target, release: stem, sha256: sha, size: bytes.length }, null, 2)); process.exit(0); }
	const parent = dirname(target);
	mkdirSync(parent, { recursive: true });
	const stage = join(parent, `.${stem}.tmp-${process.pid}`);
	const old = join(parent, `.${stem}.old-${process.pid}`);
	mkdirSync(stage, { recursive: true });
	tar(["-xzf", archive, "-C", stage, "--strip-components=1"]);
	run(["install", "--production", "--omit=optional"], { cwd: stage });
	// The tray needs both Linux binaries whatever the build host is.
	const trayPkg = JSON.parse(readFileSync(join(stage, "node_modules", "@trayjs", "trayjs", "package.json"), "utf8"));
	const specs = ["@trayjs/linux-x64", "@trayjs/linux-arm64"]
		.filter(name => trayPkg.optionalDependencies?.[name])
		.map(name => [name, `${name}@${trayPkg.optionalDependencies[name]}`]);
	if (specs.length) {
		const trayDir = join(work, "tray");
		mkdirSync(trayDir, { recursive: true });
		writeFileSync(join(trayDir, "package.json"), JSON.stringify({ name: "herd-tray-binaries", private: true }));
		run(["add", "--cpu=*", "--os=linux", "--no-save", ...specs.map(([, spec]) => spec)], { cwd: trayDir });
		for (const [name] of specs) {
			const dest = join(stage, "node_modules", ...name.split("/"));
			rmSync(dest, { recursive: true, force: true });
			cpSync(join(trayDir, "node_modules", ...name.split("/")), dest, { recursive: true });
		}
	}
	chmodSync(stage, 0o755);
	rmSync(old, { recursive: true, force: true });
	try { renameSync(target, old); } catch (e) { if (e?.code !== "ENOENT") throw e; }
	renameSync(stage, target);
	rmSync(old, { recursive: true, force: true });
	console.log(`Deployed ${stem} -> ${target} (sha256=${sha.slice(0, 12)})\nLink: omp plugin link --force ${target}`);
} finally { rmSync(work, { recursive: true, force: true }); }

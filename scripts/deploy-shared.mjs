#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const targetArg = process.argv.find(a => a.startsWith("--target="));
const target = targetArg ? resolve(targetArg.slice(9)) : join(homedir(), "public", "herdchestra");
const skipBuild = process.argv.includes("--skip-build");
const dryRun = process.argv.includes("--dry-run");
const run = (c, a, o = {}) => {
	const r = spawnSync(c, a, { cwd: ROOT, stdio: "inherit", ...o });
	if (r.error) throw r.error;
	if (r.status !== 0) throw new Error(`${c} exited ${r.status}`);
	return r;
};
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const stem = `${pkg.name}-${pkg.version}`;
const tgz = `${stem}.tgz`;
if (!skipBuild) run("bun", ["run", "web:build"]);
const work = mkdtempSync(join(tmpdir(), "herd-pack-"));
try {
	const res = run("npm", ["pack", "--json", "--pack-destination", work], { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });
	const [info] = JSON.parse(res.stdout);
	const packed = join(work, info?.filename ?? tgz);
	const sha = createHash("sha256").update(readFileSync(packed)).digest("hex");
	if (dryRun) { console.log(JSON.stringify({ dryRun: true, target, release: stem, sha256: sha, size: info?.size }, null, 2)); process.exit(0); }
	const parent = dirname(target);
	mkdirSync(parent, { recursive: true });
	const stage = join(parent, `.${stem}.tmp-${process.pid}`);
	const old = join(parent, `.${stem}.old-${process.pid}`);
	mkdirSync(stage, { recursive: true });
	run("tar", ["-xzf", packed, "-C", stage, "--strip-components=1"]);
	run("bun", ["install", "--production", "--omit=optional"], { cwd: stage });
	const trayPkgPath = join(stage, "node_modules", "@trayjs", "trayjs", "package.json");
	const trayPkg = JSON.parse(readFileSync(trayPkgPath, "utf8"));
	const trayOptDeps = trayPkg.optionalDependencies ?? {};
	const trayPackDir = join(work, "tray");
	mkdirSync(trayPackDir, { recursive: true });
	for (const name of ["@trayjs/linux-x64", "@trayjs/linux-arm64"]) {
		const version = trayOptDeps[name];
		if (!version) continue;
		const spec = `${name}@${version}`;
		const p = run("npm", ["pack", "--json", "--pack-destination", trayPackDir, spec], { cwd: stage, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });
		const [meta] = JSON.parse(p.stdout);
		const dest = join(stage, "node_modules", ...name.split("/"));
		mkdirSync(dest, { recursive: true });
		run("tar", ["-xzf", join(trayPackDir, meta.filename), "-C", dest, "--strip-components=1"], { cwd: stage });
	}
	chmodSync(stage, 0o755);
	rmSync(old, { recursive: true, force: true });
	try { renameSync(target, old); } catch (e) { if (e?.code !== "ENOENT") throw e; }
	renameSync(stage, target);
	rmSync(old, { recursive: true, force: true });
	console.log(`Deployed ${stem} ->${target} (sha256=${sha.slice(0, 12)})\nLink: omp plugin link --force${target}`);
} finally { rmSync(work, { recursive: true, force: true }); }

import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "../..");
const SRC_ROOT = path.join(ROOT, "src");

function walkJsFiles(dir) {
	const results = [];
	if (!fs.existsSync(dir)) return results;
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			results.push(...walkJsFiles(full));
		} else if (entry.isFile() && /\.(mjs|js)$/.test(entry.name)) {
			results.push(full);
		}
	}
	return results.sort();
}

function readImports(source) {
	const matches = [];
	const re = /\b(?:import|export)\b[^'"]*?\bfrom\s+["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
	let match;
	while ((match = re.exec(source)) !== null) {
		matches.push(match[1] ?? match[2]);
	}
	return matches;
}

function stripCommentsAndStrings(source) {
	return source
		.replace(/\/\*[\s\S]*?\*\//g, " ")
		.replace(/\/\/[^\n]*/g, " ")
		.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, '""');
}

describe("Ticket Station Method architectural ratchet (AGENTS.md)", () => {
	const coreFiles = walkJsFiles(path.join(SRC_ROOT, "core"));
	const domainFiles = walkJsFiles(path.join(SRC_ROOT, "core/domain"));
	const stationFiles = walkJsFiles(path.join(SRC_ROOT, "core/station"));
	const allSrcFiles = walkJsFiles(SRC_ROOT);

	test("domain and station modules contain zero async/await and zero fs/child_process I/O", () => {
		const syncTargets = [...domainFiles, ...stationFiles];
		expect(syncTargets.length).toBeGreaterThanOrEqual(12);
		for (const file of syncTargets) {
			const rel = path.relative(ROOT, file);
			const source = fs.readFileSync(file, "utf8");
			const codeOnly = stripCommentsAndStrings(source);
			expect(/\basync\s+(function|\(|[a-zA-Z_$][\w$]*\s*=>|[a-zA-Z_$][\w$]*\s*\()/.test(codeOnly), `${rel} contains async`).toBe(false);
			expect(/\bawait\b/.test(codeOnly), `${rel} contains await`).toBe(false);
			expect(/\bfor\s+await\b/.test(codeOnly), `${rel} contains for-await`).toBe(false);
			for (const spec of readImports(source)) {
				expect(spec.startsWith("node:fs"), `${rel} imports ${spec}`).toBe(false);
				expect(spec.startsWith("node:child_process"), `${rel} imports ${spec}`).toBe(false);
			}
		}
	});

	test("src/core/** never imports src/host/** or @oh-my-pi/*", () => {
		for (const file of coreFiles) {
			const rel = path.relative(ROOT, file);
			const source = fs.readFileSync(file, "utf8");
			for (const spec of readImports(source)) {
				expect(spec.includes("/host/") || spec.endsWith("/host"), `${rel} imports host: ${spec}`).toBe(false);
				expect(spec.startsWith("@oh-my-pi/"), `${rel} imports omp: ${spec}`).toBe(false);
			}
		}
	});

	test("src/core/domain/** never imports station, tickets, tools, or engine", () => {
		for (const file of domainFiles) {
			const rel = path.relative(ROOT, file);
			const source = fs.readFileSync(file, "utf8");
			for (const spec of readImports(source)) {
				expect(/\/(station|tickets|tools|engine)(\/|\.mjs|$)/.test(spec), `${rel} upward import ${spec}`).toBe(false);
			}
		}
	});

	test("StewardStation and WorkerStation never import each other", () => {
		const steward = fs.readFileSync(path.join(SRC_ROOT, "core/station/steward-station.mjs"), "utf8");
		const worker = fs.readFileSync(path.join(SRC_ROOT, "core/station/worker-station.mjs"), "utf8");
		expect(readImports(steward).some((s) => s.includes("worker-station"))).toBe(false);
		expect(readImports(worker).some((s) => s.includes("steward-station"))).toBe(false);
	});

	test("zero retired 13.x legacy symbols exist anywhere in src/**", () => {
		const retired = [
			"HERD_STEWARD_14",
			"scope_fork",
			"scope_join",
			"scope_return",
			"scope_abandon",
			"scope_broadcast",
			"herd-goal",
			"branch-manager",
			"child-display",
			"deer-flow",
			"panhandle",
			"occam",
			"dafny",
		];
		for (const file of allSrcFiles) {
			const rel = path.relative(ROOT, file);
			const source = fs.readFileSync(file, "utf8");
			for (const token of retired) {
				expect(source.includes(token), `${rel} still mentions retired symbol "${token}"`).toBe(false);
			}
		}
	});

	test("package.json extension entries and src/index.mjs export boundary are intact", async () => {
		const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
		expect(pkg.omp?.extensions).toEqual(["./src/host/main.mjs", "./src/ui/main.mjs"]);
		expect(fs.existsSync(path.join(ROOT, "src/host/main.mjs"))).toBe(true);
		expect(fs.existsSync(path.join(ROOT, "src/ui/main.mjs"))).toBe(true);

		const indexMod = await import(path.join(ROOT, "src/index.mjs"));
		expect(Object.keys(indexMod)).toEqual(["createEngine"]);
	});
});

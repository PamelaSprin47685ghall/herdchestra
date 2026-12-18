import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = path.resolve(import.meta.dir, "../..");
const SRC_ROOT = path.join(ROOT, "src");
const UI_ROOT = path.join(SRC_ROOT, "ui");
const SHARED_ROOT = path.join(SRC_ROOT, "shared");
const WEB_SRC_ROOT = path.join(ROOT, "web/src");

function walkFiles(dir, pattern) {
	const results = [];
	if (!fs.existsSync(dir)) return results;
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			results.push(...walkFiles(full, pattern));
		} else if (entry.isFile() && pattern.test(entry.name)) {
			results.push(full);
		}
	}
	return results.sort();
}

function readImports(source) {
	const matches = [];
	const re =
		/\b(?:import|export)\b[^'"]*?\bfrom\s+["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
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

describe("Herdchestra Web UI architectural & vendor compliance ratchet", () => {
	const coreFiles = walkFiles(path.join(SRC_ROOT, "core"), /\.(mjs|js)$/);
	const hostFiles = walkFiles(path.join(SRC_ROOT, "host"), /\.(mjs|js)$/);
	const uiFiles = walkFiles(UI_ROOT, /\.(mjs|js)$/);
	const uiDomainFiles = walkFiles(path.join(UI_ROOT, "domain"), /\.(mjs|js)$/);
	const uiStationFiles = walkFiles(path.join(UI_ROOT, "station"), /\.(mjs|js)$/);
	const sharedFiles = walkFiles(SHARED_ROOT, /\.(mjs|js)$/);
	const webSrcFiles = walkFiles(WEB_SRC_ROOT, /\.(ts|tsx|mjs|js)$/);

	test("dual orthogonal extensions: src/core & src/host have zero cross-imports with src/ui", () => {
		expect(uiFiles.length).toBeGreaterThanOrEqual(20);

		for (const file of [...coreFiles, ...hostFiles]) {
			const rel = path.relative(ROOT, file);
			const source = fs.readFileSync(file, "utf8");
			for (const spec of readImports(source)) {
				const resolved = spec.startsWith(".") ? path.resolve(path.dirname(file), spec) : spec;
				expect(
					resolved.startsWith(UI_ROOT + path.sep) || resolved === UI_ROOT,
					`${rel} illegally imports UI module: ${spec}`,
				).toBe(false);
			}
		}

		for (const file of uiFiles) {
			const rel = path.relative(ROOT, file);
			const source = fs.readFileSync(file, "utf8");
			for (const spec of readImports(source)) {
				const resolved = spec.startsWith(".") ? path.resolve(path.dirname(file), spec) : spec;
				expect(
					resolved.startsWith(path.join(SRC_ROOT, "core") + path.sep) ||
						resolved.startsWith(path.join(SRC_ROOT, "host") + path.sep),
					`${rel} illegally imports core/host module: ${spec}`,
				).toBe(false);
			}
		}
	});

	test("src/ui/domain/** and src/ui/station/** obey Ticket Station synchronous purity", () => {
		const syncTargets = [...uiDomainFiles, ...uiStationFiles];
		expect(uiDomainFiles.length).toBeGreaterThanOrEqual(12);
		expect(uiStationFiles.length).toBeGreaterThanOrEqual(1);

		for (const file of syncTargets) {
			const rel = path.relative(ROOT, file);
			const source = fs.readFileSync(file, "utf8");
			const codeOnly = stripCommentsAndStrings(source);
			expect(
				/\basync\s+(function|\(|[a-zA-Z_$][\w$]*\s*=>|[a-zA-Z_$][\w$]*\s*\()/.test(codeOnly),
				`${rel} contains async keyword`,
			).toBe(false);
			expect(/\bawait\b/.test(codeOnly), `${rel} contains await`).toBe(false);
			expect(/\bfor\s+await\b/.test(codeOnly), `${rel} contains for-await`).toBe(false);

			for (const spec of readImports(source)) {
				expect(spec.startsWith("node:fs"), `${rel} imports ${spec}`).toBe(false);
				expect(spec.startsWith("node:http"), `${rel} imports ${spec}`).toBe(false);
				expect(spec.startsWith("node:https"), `${rel} imports ${spec}`).toBe(false);
				expect(spec.startsWith("node:child_process"), `${rel} imports ${spec}`).toBe(false);
				expect(spec.startsWith("@oh-my-pi/"), `${rel} imports ${spec}`).toBe(false);
			}
		}
	});

	test("UI layer dependency direction: domain never imports station/tickets/runtime; stations never import tickets/runtime or each other", () => {
		for (const file of uiDomainFiles) {
			const rel = path.relative(ROOT, file);
			const source = fs.readFileSync(file, "utf8");
			for (const spec of readImports(source)) {
				expect(
					/\/(station|tickets|runtime)(\/|\.mjs|$)/.test(spec),
					`${rel} illegally imports upward: ${spec}`,
				).toBe(false);
			}
		}

		for (const file of uiStationFiles) {
			const rel = path.relative(ROOT, file);
			const source = fs.readFileSync(file, "utf8");
			for (const spec of readImports(source)) {
				expect(
					/\/(tickets|runtime)(\/|\.mjs|$)/.test(spec),
					`${rel} illegally imports ${spec}`,
				).toBe(false);
			}
		}

		const bridge = fs.readFileSync(path.join(UI_ROOT, "station/bridge-station.mjs"), "utf8");
		const manager = fs.readFileSync(path.join(UI_ROOT, "station/manager-station.mjs"), "utf8");
		expect(readImports(bridge).some((s) => s.includes("manager-station"))).toBe(false);
		expect(readImports(manager).some((s) => s.includes("bridge-station"))).toBe(false);
	});

	test("src/shared/** is purely isomorphic (zero node:*, zero DOM, zero host SDK)", () => {
		expect(sharedFiles.length).toBeGreaterThanOrEqual(2);
		for (const file of sharedFiles) {
			const rel = path.relative(ROOT, file);
			const source = fs.readFileSync(file, "utf8");
			const codeOnly = stripCommentsAndStrings(source);
			for (const spec of readImports(source)) {
				expect(spec.startsWith("node:"), `${rel} imports Node built-in ${spec}`).toBe(false);
				expect(spec.startsWith("@oh-my-pi/"), `${rel} imports host SDK ${spec}`).toBe(false);
			}
			expect(/\b(window|document|process)\b/.test(codeOnly), `${rel} touches runtime global`).toBe(
				false,
			);
		}
	});

	test("every SERVER_FRAMES entry in src/ui/domain/protocol.mjs is handled in web/src/protocol/{store,reducers/frames}.ts", async () => {
		const { SERVER_FRAMES } = await import(path.join(UI_ROOT, "domain/protocol.mjs"));
		expect(SERVER_FRAMES.has("subagent.update")).toBe(true);
		expect(SERVER_FRAMES.has("artifact.update")).toBe(true);
		expect(SERVER_FRAMES.has("telemetry.update")).toBe(true);
		expect(SERVER_FRAMES.size).toBeGreaterThan(0);

		const storeSource = fs.readFileSync(path.join(WEB_SRC_ROOT, "protocol/store.ts"), "utf8");
		const framesSource = fs.readFileSync(
			path.join(WEB_SRC_ROOT, "protocol/reducers/frames.ts"),
			"utf8",
		);
		const combined = `${storeSource}\n${framesSource}`;

		for (const frameName of SERVER_FRAMES) {
			expect(
				combined.includes(`case "${frameName}":`) || combined.includes(`case '${frameName}':`),
				`Browser protocol store/reducers missing handler for SERVER_FRAMES entry "${frameName}"`,
			).toBe(true);
		}
	});

	test("every src/ui/**/*.mjs module dynamically imports cleanly with zero broken relative paths", async () => {
		for (const file of uiFiles) {
			const mod = await import(file);
			expect(mod, `Failed to import ${path.relative(ROOT, file)}`).toBeTruthy();
		}
	});

	test("zero retired 13.x legacy symbols exist anywhere in src/** or web/src/**", () => {
		const retired = [
			"scope_fork",
			"scope_join",
			"scope_return",
			"scope_abandon",
			"scope_broadcast",
			"herdchestra-lite2",
			"herdchestra-lite2.user-abort.v1",
			"occam",
			"panhandle",
		];
		const allTargets = [...walkFiles(SRC_ROOT, /\.(mjs|js)$/), ...webSrcFiles];
		for (const file of allTargets) {
			const rel = path.relative(ROOT, file);
			const source = fs.readFileSync(file, "utf8");
			for (const token of retired) {
				expect(source.includes(token), `${rel} still contains retired token "${token}"`).toBe(
					false,
				);
			}
		}
	});

	test("DeerFlow read-only vendor compliance and clean built SPA artifacts", () => {
		const vendorDir = path.join(ROOT, "vendor/deer-flow");
		const componentsDir = path.join(vendorDir, "frontend/src/components");
		expect(fs.existsSync(vendorDir)).toBe(true);
		expect(fs.existsSync(componentsDir)).toBe(true);

		if (fs.existsSync(path.join(vendorDir, ".git"))) {
			const status = spawnSync("git", ["-C", vendorDir, "status", "--porcelain"], {
				encoding: "utf8",
			});
			expect(status.status).toBe(0);
			expect(status.stdout.trim(), "vendor/deer-flow must remain 100% unmodified").toBe("");
		}

		const appCss = fs.readFileSync(path.join(WEB_SRC_ROOT, "styles/app.css"), "utf8");
		expect(appCss.includes("../../../deer-flow")).toBe(false);
		expect(appCss.includes(".deer-flow-src")).toBe(true);

		for (const artifact of ["index.html", "main.js", "app.css", "main.css"]) {
			const target = path.join(ROOT, "web/dist", artifact);
			expect(fs.existsSync(target), `Missing built artifact web/dist/${artifact}`).toBe(true);
			expect(fs.statSync(target).size, `Empty built artifact web/dist/${artifact}`).toBeGreaterThan(
				0,
			);
		}
	});
});

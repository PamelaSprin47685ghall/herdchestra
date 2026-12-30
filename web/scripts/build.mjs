import {
	existsSync,
	mkdirSync,
	copyFileSync,
	cpSync,
	readdirSync,
	unlinkSync,
	lstatSync,
	symlinkSync,
	rmSync,
} from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { lucideIcons } from "./lucide.mjs";
import { publishAssets } from "./assets.mjs";
import { prepareFonts } from "./prepare-fonts.mjs";
import { buildDefaultFormData, parseAskHtmlForm } from "../../src/ui/domain/html-form.mjs";

const WEB_ROOT = path.resolve(import.meta.dir, "..");
const REPO_ROOT = path.resolve(WEB_ROOT, "..");

function resolveDeerFlowSrc() {
	const candidates = [
		process.env.DEER_FLOW_SRC,
		path.join(REPO_ROOT, "vendor/deer-flow/frontend/src"),
		path.join(REPO_ROOT, "deer-flow/frontend/src"),
		path.resolve(REPO_ROOT, "../deer-flow/frontend/src"),
	].filter(Boolean);
	for (const candidate of candidates) {
		const resolved = path.resolve(candidate);
		if (
			existsSync(path.join(resolved, "components/ui/button.tsx")) &&
			existsSync(path.join(resolved, "components/ai-elements/message.tsx"))
		) {
			return resolved;
		}
	}
	return null;
}

const SRC = resolveDeerFlowSrc();
if (!SRC) {
	console.error(
		"DeerFlow frontend source not found. Set DEER_FLOW_SRC or place DeerFlow at ./deer-flow/frontend/src or ../deer-flow/frontend/src.",
	);
	process.exit(1);
}

// Keep one stable local symlink (`web/.deer-flow-src`) so Tailwind `@source`
// and TypeScript `paths` never hardcode fragile relative parent hops.
const LINK_PATH = path.join(WEB_ROOT, ".deer-flow-src");
try {
	const existing = lstatSync(LINK_PATH);
	if (existing.isSymbolicLink() || existing.isFile()) {
		unlinkSync(LINK_PATH);
	} else {
		rmSync(LINK_PATH, { recursive: true, force: true });
	}
} catch {
	// Symlink does not exist yet.
}
symlinkSync(SRC, LINK_PATH, "dir");

const SHIM = path.join(WEB_ROOT, "deerflow/shims");
const includeExample = process.argv.includes("--with-example");
const DIST = path.join(WEB_ROOT, "dist");
mkdirSync(DIST, { recursive: true });
const generated = /^(?:chunk-[\w-]+|(?:main|app|login|turns|highlight-worker)-[a-f0-9]{16})\.(?:css|js)(?:\.(?:gz|br))?$/;
for (const name of readdirSync(DIST)) {
	const sidecar = /\.(?:css|js)\.(?:gz|br)$/.test(name);
	if (generated.test(name) || sidecar || (!includeExample && ["turns.js", "turns.html"].includes(name))) {
		unlinkSync(path.join(DIST, name));
	}
}

rmSync(path.join(DIST, "fonts"), { recursive: true, force: true });
mkdirSync(path.join(DIST, "fonts"));

const shimMap = {
	"lib/utils": "lib/utils.ts",
	"lib/ime": "lib/ime.ts",
	"core/clipboard": "core/clipboard.ts",
	"core/i18n/hooks": "core/i18n/hooks.ts",
	"core/streamdown/preprocess": "core/streamdown/preprocess.ts",
	"core/streamdown/plugins": "core/streamdown/plugins.ts",
	"core/uploads": "core/uploads.ts",
};

const resolveSource = (key) => {
	const base = path.join(SRC, key);
	for (const ext of ["", ".tsx", ".ts", ".jsx", ".js", "/index.tsx", "/index.ts"]) {
		if (existsSync(base + ext)) return base + ext;
	}
	return base;
};

const resolver = {
	name: "deerflow-resolver",
	setup(build) {
		build.onResolve({ filter: /.*/ }, (args) => {
			const p = args.path;
			// Bun otherwise embeds every KaTeX font format in the workbench CSS.
			if (/^fonts\/KaTeX_[\w-]+\.(?:woff2?|ttf)$/.test(p)) {
				copyFileSync(path.join(args.resolveDir, p), path.join(DIST, p));
				return { path: `/dist/${p}`, external: true };
			}
			if (p.startsWith("node:")) return { path: p, external: true };
			if (p.startsWith("@herd/deer-flow-ui/")) {
				const key = "components/" + p.slice("@herd/deer-flow-ui/".length);
				return { path: resolveSource(key) };
			}
			if (p.startsWith("@/")) {
				const key = p.slice(2);
				if (shimMap[key]) return { path: path.join(SHIM, shimMap[key]) };
				return { path: resolveSource(key) };
			}
			if (p.startsWith(".") || p.startsWith("/") || p.startsWith("#")) return undefined;
			if (p === "nanoid") return { path: path.join(WEB_ROOT, "node_modules/nanoid/index.browser.js") };
			const resolved = Bun.resolveSync(p, WEB_ROOT);
			return { path: path.isAbsolute(resolved) ? resolved : path.resolve(WEB_ROOT, resolved) };
		});
	},
};

const entry = path.join(WEB_ROOT, "src/main.tsx");
function exampleForm() {
	const form = parseAskHtmlForm(`<form><fieldset><legend>希望按什么顺序排列搜索结果？</legend>
		<label><input type="radio" name="sort" value="相关度" required>相关度</label>
		<label><input type="radio" name="sort" value="修改时间">修改时间</label>
		<label><input type="radio" name="sort" value="文件名">文件名</label>
	</fieldset></form>`);
	return { contexts: form.contexts, fields: form.fields, defaults: buildDefaultFormData(form) };
}
if (existsSync(entry)) {
	const result = await Bun.build({
		define: {
			"process.env.NODE_ENV": JSON.stringify("production"),
			...(includeExample ? { __DEMO_FORM__: JSON.stringify(exampleForm()) } : {}),
		},
		entrypoints: [
			entry,
			path.join(WEB_ROOT, "src/highlight-worker.ts"),
			...(includeExample ? [path.join(WEB_ROOT, "src/turns.tsx")] : []),
		],
		outdir: DIST,
		target: "browser",
		splitting: true,
		publicPath: "/dist/",
		minify: true,
		plugins: [lucideIcons(WEB_ROOT), resolver],
	});
	if (!result.success) {
		for (const log of result.logs) console.error(log);
		process.exit(1);
	}
	console.log(`JS build ok (DeerFlow source: ${SRC})`);
} else {
	console.log("JS entry missing (web/src/main.tsx); skipped JS build");
}

const tailwind = path.join(WEB_ROOT, "node_modules/.bin/tailwindcss");
for (const name of ["app.css", "login.css"]) {
	const cssIn = path.join(WEB_ROOT, "src/styles", name);
	const css = spawnSync(tailwind, ["-i", cssIn, "-o", path.join(DIST, name), "--minify"], {
		cwd: WEB_ROOT,
		stdio: "inherit",
	});
	if (css.status !== 0) process.exit(css.status ?? 1);
}

if (includeExample) {
	copyFileSync(path.join(WEB_ROOT, "src/turns.html"), path.join(DIST, "turns.html"));
}
copyFileSync(path.join(WEB_ROOT, "src/index.html"), path.join(DIST, "index.html"));
cpSync(path.join(WEB_ROOT, "src/brand"), path.join(DIST, "brand"), { recursive: true });
copyFileSync(path.join(WEB_ROOT, "src/favicon.ico"), path.join(DIST, "favicon.ico"));
await prepareFonts(DIST);
publishAssets(DIST, includeExample);
console.log("CSS + html build ok");

import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";

function version(name, bytes) {
	const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
	return name.replace(/(\.[^.]+)$/, "-" + hash + "$1");
}

function compress(file, alias) {
	const bytes = readFileSync(file);
	if (bytes.length < 512) return;
	const br = brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } });
	const gz = gzipSync(bytes, { level: 9 });
	for (const name of alias ? [file, alias] : [file]) {
		if (br.length < bytes.length) writeFileSync(name + ".br", br);
		if (gz.length < bytes.length) writeFileSync(name + ".gz", gz);
	}
}

// Only preload static imports. The highlighter's language modules stay lazy.
function staticImports(dist, name, seen = new Set()) {
	const source = readFileSync(join(dist, name), "utf8");
	for (const [, chunk] of source.matchAll(/\bimport\s*(?:[^;"'()]*?\bfrom\s*)?["']\/dist\/(chunk-[\w-]+\.js)["']/g)) {
		if (seen.has(chunk)) continue;
		seen.add(chunk);
		staticImports(dist, chunk, seen);
	}
	return seen;
}

export function publishAssets(dist, example) {
	const fontSheets = readdirSync(join(dist, "fonts"))
		.filter(name => /^(?:fonts|sans|serif)\.css$/.test(name)).map(name => "fonts/" + name);
	const shards = new Map();
	for (const sheet of [...fontSheets, "main.css"]) {
		const fonts = join(dist, sheet);
		const css = readFileSync(fonts, "utf8").replace(/\/dist\/(fonts\/[\w./-]+\.(?:woff2?|ttf))\b/g, (_, name) => {
			if (!shards.has(name)) {
				const path = join(dist, name);
				const hashed = version(name, readFileSync(path));
				renameSync(path, join(dist, hashed));
				shards.set(name, hashed);
			}
			return "/dist/" + shards.get(name);
		});
		writeFileSync(fonts, css);
	}
	const entries = ["main.js", "main.css", "app.css", "login.css", ...fontSheets, "highlight-worker.js"];
	if (example) entries.push("turns.js");
	const urls = new Map();
	for (const name of entries) {
		const file = join(dist, name);
		const data = readFileSync(file);
		const hashed = version(name, data);
		urls.set("/dist/" + name, "/dist/" + hashed);
		// Stable entry paths are still used by older clients and release checks.
		writeFileSync(join(dist, hashed), data);
		compress(join(dist, hashed), file);
	}
	for (const name of readdirSync(dist)) {
		if (/^chunk-[\w-]+\.js$/.test(name)) compress(join(dist, name));
	}
	for (const name of example ? ["index", "turns"] : ["index"]) {
		const file = join(dist, name + ".html");
		let html = readFileSync(file, "utf8");
		for (const [plain, hashed] of urls) html = html.replaceAll('"' + plain + '"', '"' + hashed + '"');
		const imports = staticImports(dist, name === "index" ? "main.js" : "turns.js");
		const hints = [...imports].map(chunk => `<link rel="modulepreload" href="/dist/${chunk}">`);
		hints.push(`<meta name="highlight-worker" content="${urls.get("/dist/highlight-worker.js")}">`);
		writeFileSync(file, html.replace("</head>", "  " + hints.join("\n    ") + "\n  </head>"));
	}
}

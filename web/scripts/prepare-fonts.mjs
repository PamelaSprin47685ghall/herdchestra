import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const WEB_ROOT = path.resolve(import.meta.dir, "..");
const REPO_ROOT = path.resolve(WEB_ROOT, "..");
const CACHE_ROOT = path.join(os.tmpdir(), "herdchestra-fonts-cache", "sarasa-term-sc-v4");

// Full CJK + Latin upright monospace faces (all weights).
const SARASA_UPRIGHT_VARIANTS = [
	{ key: "regular", file: "SarasaTermSC-Regular.ttf", weight: "400" },
	{ key: "semibold", file: "SarasaTermSC-SemiBold.ttf", weight: "600" },
	{ key: "bold", file: "SarasaTermSC-Bold.ttf", weight: "700" },
];

// Built-in Sarasa Term SC italic faces restricted strictly to Latin/ASCII/symbols
// (zero CJK glyphs — CJK in monospace italic falls onto upright Noto Sans CJK SC).
const SARASA_LATIN_ITALIC_VARIANTS = [
	{ key: "italic-latin", file: "SarasaTermSC-Italic.ttf", weight: "400" },
	{ key: "semibold-italic-latin", file: "SarasaTermSC-SemiBoldItalic.ttf", weight: "600" },
	{ key: "bold-italic-latin", file: "SarasaTermSC-BoldItalic.ttf", weight: "700" },
];

// Keep all printable ASCII (U+0020..U+007E) inside one single WOFF2 slice so
// HarfBuzz GSUB contextual ligatures (->, =>, !==, ===, <=, >=, |>, ::, /*)
// never split across separate @font-face subsets.
const PRINTABLE_ASCII_SUBSET = Array.from({ length: 0x7f - 0x20 }, (_, i) => 0x20 + i);

function range(start, endInclusive) {
	return Array.from({ length: endInclusive - start + 1 }, (_, i) => start + i);
}

const LATIN_ITALIC_UNICODE_RANGE =
	"U+0020-007E, U+00A0-024F, U+0370-03FF, U+2000-206F, U+2190-22FF, U+2500-257F";

// Non-CJK Latin + Greek + Punctuation + Math + Arrows + Symbols for built-in monospace italic.
const LATIN_ITALIC_SUBSET = [
	...range(0x0020, 0x007e), // Printable ASCII + programming ligatures
	...range(0x00a0, 0x024f), // Latin-1 Supplement + Extended-A/B
	...range(0x0370, 0x03ff), // Greek (math/identifiers)
	...range(0x2000, 0x206f), // General punctuation
	...range(0x2190, 0x22ff), // Arrows + mathematical operators
	...range(0x2500, 0x257f), // Box drawing
];

function findInstalledPkg(pkgName) {
	for (const base of [WEB_ROOT, REPO_ROOT]) {
		const candidate = path.join(base, "node_modules", pkgName);
		if (existsSync(path.join(candidate, "package.json"))) return candidate;
	}
	try {
		const req = createRequire(path.join(WEB_ROOT, "package.json"));
		return path.dirname(req.resolve(`${pkgName}/package.json`));
	} catch {
		return null;
	}
}

function findSarasaTermScDir() {
	const home = os.homedir();
	const candidates = [
		process.env.HERD_SARASA_TERM_SC_DIR,
		"/usr/share/fonts/TTF",
		"/usr/share/fonts/sarasa-gothic",
		"/usr/local/share/fonts",
		path.join(home, ".local/share/fonts"),
		path.join(home, "Library/Fonts"),
		"/Library/Fonts",
	].filter(Boolean);
	for (const dir of candidates) {
		if (existsSync(path.join(dir, "SarasaTermSC-Regular.ttf"))) return dir;
	}
	return null;
}

function copyDirFiles(srcDir, dstDir, filter = () => true) {
	mkdirSync(dstDir, { recursive: true });
	for (const name of readdirSync(srcDir)) {
		if (!filter(name)) continue;
		const src = path.join(srcDir, name);
		const dst = path.join(dstDir, name);
		if (!existsSync(dst)) copyFileSync(src, dst);
	}
}

function stageNotoSerifCjkSc(fontsDistDir) {
	const pkgDir = findInstalledPkg("@fontsource-variable/noto-serif-sc");
	if (!pkgDir) return { ok: false, css: "" };
	const filesDir = path.join(pkgDir, "files");
	const cssPath = path.join(pkgDir, "index.css");
	if (!existsSync(filesDir) || !existsSync(cssPath)) return { ok: false, css: "" };

	const outDir = path.join(fontsDistDir, "noto-serif-sc");
	copyDirFiles(filesDir, outDir, (name) => name.endsWith(".woff2"));

	const rawCss = readFileSync(cssPath, "utf8");
	const rewritten = rawCss
		.replaceAll("'Noto Serif SC Variable'", '"Noto Serif CJK SC"')
		.replaceAll("url(./files/", 'url("/dist/fonts/noto-serif-sc/')
		.replaceAll(".woff2)", '.woff2")');
	return { ok: true, css: `/* Self-hosted Noto Serif CJK SC (Upright proportional body, Variable WOFF2) */\n${rewritten}\n` };
}

// Fontsource mixes Latin and Han in some shards. Keep each shard's original
// coverage when giving Chinese text priority over the system UI font.
const HAN_RANGES = [
	[0x2013, 0x2014], [0x2018, 0x2019], [0x201c, 0x201d], [0x2026, 0x2026],
	[0x2e80, 0x303f], [0x31c0, 0x31ef], [0x3400, 0x4dbf], [0x4e00, 0x9fff],
	[0xf900, 0xfaff], [0xfe10, 0xfe1f], [0xfe30, 0xfe4f], [0xff01, 0xff60],
	[0x20000, 0x323af],
];

export function hanFontFaces(sansCss) {
	const faces = [];
	for (const [face] of sansCss.matchAll(/@font-face\s*\{[^}]*\}/g)) {
		const coverage = face.match(/unicode-range:\s*([^;]+);/i);
		if (!coverage) continue;
		const ranges = [];
		for (const [, start, end = start] of coverage[1].matchAll(/U\+([\da-f]+)(?:-([\da-f]+))?/gi)) {
			const first = parseInt(start, 16);
			const last = parseInt(end, 16);
			for (const [low, high] of HAN_RANGES) {
				if (high < first || low > last) continue;
				const a = Math.max(first, low).toString(16);
				const b = Math.min(last, high).toString(16);
				ranges.push(a === b ? `U+${a}` : `U+${a}-${b}`);
			}
		}
		if (ranges.length) {
			faces.push(face.replace('"Noto Sans CJK SC"', '"Herdchestra Han"')
				.replace(coverage[0], `unicode-range: ${ranges.join(",")};`));
		}
	}
	return faces.join("\n");
}

function stageNotoSansCjkSc(fontsDistDir) {
	const pkgDir = findInstalledPkg("@fontsource-variable/noto-sans-sc");
	if (!pkgDir) return { ok: false, css: "", monoItalicCjkCss: "" };
	const filesDir = path.join(pkgDir, "files");
	const cssPath = path.join(pkgDir, "index.css");
	if (!existsSync(filesDir) || !existsSync(cssPath)) return { ok: false, css: "", monoItalicCjkCss: "" };

	const outDir = path.join(fontsDistDir, "noto-sans-sc");
	copyDirFiles(filesDir, outDir, (name) => name.endsWith(".woff2"));

	const rawCss = readFileSync(cssPath, "utf8")
		.replaceAll("url(./files/", 'url("/dist/fonts/noto-sans-sc/')
		.replaceAll(".woff2)", '.woff2")');

	// Register upright Noto Sans CJK SC as:
	// 1) its own family ("Noto Sans CJK SC", normal)
	// 2) the `font-style: italic` face of "Noto Serif CJK SC" (proportional serif italic -> upright sans)
	// 3) a dedicated CJK fallback family "Sarasa Term SC CJK" (`font-style: italic`, placed right
	//    after "Sarasa Term SC" in `--font-mono`): avoids any variable-vs-static weight-range clash
	//    so Latin/ASCII always loads genuine built-in Sarasa Term SC Italic while CJK falls cleanly
	//    to upright Noto Sans CJK SC with zero extra WOFF2 files!
	const asSans = rawCss.replaceAll("'Noto Sans SC Variable'", '"Noto Sans CJK SC"');
	const asSerifItalic = rawCss
		.replaceAll("'Noto Sans SC Variable'", '"Noto Serif CJK SC"')
		.replaceAll("font-style: normal;", "font-style: italic;");
	const asMonoItalicCjk = rawCss
		.replaceAll("'Noto Sans SC Variable'", '"Sarasa Term SC CJK"')
		.replaceAll("font-style: normal;", "font-style: italic;");

	return {
		ok: true,
		sans: asSans + "\n" + hanFontFaces(asSans),
		serifItalic: asSerifItalic,
		monoItalicCjkCss:
			`/* Upright Noto Sans CJK SC fallback for CJK inside monospace italic */\n${asMonoItalicCjk}\n`,
	};
}

async function splitSarasaVariant(fontSplit, srcDir, fontsDistDir, variant, opts) {
	const ttfPath = path.join(srcDir, variant.file);
	if (!existsSync(ttfPath)) return null;
	const st = statSync(ttfPath);
	const stamp = `${st.size}:${Math.trunc(st.mtimeMs)}:${opts.stampTag}`;
	const cacheDir = path.join(CACHE_ROOT, variant.key);
	const stampPath = path.join(cacheDir, ".stamp");
	const cachedCssPath = path.join(cacheDir, "result.css");

	if (!existsSync(stampPath) || readFileSync(stampPath, "utf8").trim() !== stamp || !existsSync(cachedCssPath)) {
		rmSync(cacheDir, { recursive: true, force: true });
		mkdirSync(cacheDir, { recursive: true });
		const input = new Uint8Array(readFileSync(ttfPath));
		await fontSplit({
			input,
			outDir: cacheDir,
			subsets: opts.subsets,
			languageAreas: opts.languageAreas,
			autoSubset: opts.autoSubset,
			subsetRemainChars: opts.subsetRemainChars,
			css: {
				fontFamily: "Sarasa Term SC",
				fontWeight: variant.weight,
				fontStyle: opts.style,
				localFamily: false,
				compress: true,
				fileName: "result.css",
			},
			silent: true,
			testHtml: false,
			reporter: false,
		});
		writeFileSync(stampPath, `${stamp}\n`);
	}

	const outDir = path.join(fontsDistDir, "sarasa-term-sc", variant.key);
	rmSync(outDir, { recursive: true, force: true });

	if (opts.pinUnicodeRange) {
		const woff2Files = readdirSync(cacheDir).filter((name) => name.endsWith(".woff2"));
		// Pick the ASCII/Latin chunk (guaranteed to exist from subsets: [LATIN_ITALIC_SUBSET]).
		const rawCss = readFileSync(cachedCssPath, "utf8");
		const asciiRule = rawCss
			.split("@font-face")
			.slice(1)
			.find((rule) => /U\+(?:00)?20-7E/i.test(rule));
		const matchedFile = asciiRule?.match(/url\("\.\/([^"]+\.woff2)"\)/)?.[1] ?? woff2Files[0];
		if (!matchedFile) return null;
		mkdirSync(outDir, { recursive: true });
		copyFileSync(path.join(cacheDir, matchedFile), path.join(outDir, matchedFile));
		return `@font-face{font-family:"Sarasa Term SC";src:url("/dist/fonts/sarasa-term-sc/${variant.key}/${matchedFile}") format("woff2");font-style:${opts.style};font-display:swap;font-weight:${variant.weight};unicode-range:${opts.pinUnicodeRange};}`;
	}

	copyDirFiles(cacheDir, outDir, (name) => name.endsWith(".woff2"));

	return readFileSync(cachedCssPath, "utf8")
		.replace(/local\([^)]*\)\s*,\s*/g, "")
		.replaceAll('url("./', `url("/dist/fonts/sarasa-term-sc/${variant.key}/`);
}

async function stageSarasaTermSc(fontsDistDir, monoItalicCjkCss) {
	const splitPkgDir = findInstalledPkg("cn-font-split");
	const srcDir = findSarasaTermScDir();
	if (!splitPkgDir || !srcDir) return { ok: false, css: "" };

	let fontSplit;
	try {
		const mod = await import(path.join(splitPkgDir, "dist/auto.mjs"));
		fontSplit = mod.fontSplit;
	} catch {
		return { ok: false, css: "" };
	}
	if (typeof fontSplit !== "function") return { ok: false, css: "" };

	const cssBlocks = ["/* Self-hosted Sarasa Term SC (Upright full CJK+Latin, GSUB calt/dlig preserved) */"];
	let stagedCount = 0;

	for (const variant of SARASA_UPRIGHT_VARIANTS) {
		const css = await splitSarasaVariant(fontSplit, srcDir, fontsDistDir, variant, {
			stampTag: "ascii-lig-upright-v4",
			subsets: [PRINTABLE_ASCII_SUBSET],
			languageAreas: true,
			autoSubset: true,
			subsetRemainChars: true,
			style: "normal",
		});
		if (css) {
			cssBlocks.push(css);
			stagedCount += 1;
		}
	}

	// Declare upright Noto Sans CJK SC for "Sarasa Term SC" italic FIRST (covers CJK),
	// then declare built-in Latin-only Sarasa Term SC Italic AFTER it so CSS Fonts 4
	// reverse-order unicode-range matching picks true built-in italic for Latin/symbols
	// while keeping CJK upright in Noto Sans CJK SC!
	if (monoItalicCjkCss) cssBlocks.push(monoItalicCjkCss);

	cssBlocks.push("/* Built-in Sarasa Term SC Italic for Latin/ASCII/symbols only (overrides CJK italic base for ASCII/Latin) */");
	for (const variant of SARASA_LATIN_ITALIC_VARIANTS) {
		const css = await splitSarasaVariant(fontSplit, srcDir, fontsDistDir, variant, {
			stampTag: "latin-italic-v4",
			subsets: [LATIN_ITALIC_SUBSET],
			languageAreas: false,
			autoSubset: false,
			subsetRemainChars: false,
			style: "italic",
			pinUnicodeRange: LATIN_ITALIC_UNICODE_RANGE,
		});
		if (css) {
			cssBlocks.push(css);
			stagedCount += 1;
		}
	}

	if (stagedCount === 0) return { ok: false, css: "" };
	return { ok: true, css: `${cssBlocks.join("\n")}\n` };
}

export async function prepareFonts(distDir) {
	const fontsDistDir = path.join(distDir, "fonts");
	mkdirSync(fontsDistDir, { recursive: true });

	const serif = stageNotoSerifCjkSc(fontsDistDir);
	const sans = stageNotoSansCjkSc(fontsDistDir);
	const sarasa = await stageSarasaTermSc(fontsDistDir, sans.monoItalicCjkCss);

	const families = { sans: sans.sans ?? "", serif: [serif.css, sans.serifItalic].filter(Boolean).join("\n") };
	for (const [family, css] of Object.entries(families)) {
		writeFileSync(path.join(fontsDistDir, family + ".css"), css || "/* Use system fallback */");
	}
	// The standalone example still uses all faces.
	const combined = [families.serif, families.sans, sarasa.css].filter(Boolean).join("\n");
	writeFileSync(path.join(fontsDistDir, "fonts.css"), combined || "/* Optional web fonts not staged */\n");

	console.log(
		`Fonts staged (Noto Serif CJK SC: ${serif.ok ? "woff2" : "fallback"}, Noto Sans CJK SC [italic]: ${sans.ok ? "woff2" : "fallback"}, Sarasa Term SC [upright+latin-italic]: ${sarasa.ok ? "woff2" : "fallback"})`,
	);
	return { serif: serif.ok, sans: sans.ok, sarasa: sarasa.ok };
}

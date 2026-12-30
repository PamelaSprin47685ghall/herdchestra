import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { publishAssets } from "../../web/scripts/assets.mjs";
import { createManagerServer } from "../../src/ui/runtime/server.mjs";

function build(dir) {
	mkdirSync(join(dir, "fonts"));
	const sources = {
		"index.html": '<head><meta name="font-sans" content="/dist/fonts/sans.css"><link href="/dist/login.css"><link href="/dist/fonts/fonts.css"><link href="/dist/app.css"><link href="/dist/main.css"></head><script src="/dist/main.js"></script>',
		"main.js": 'import{a}from"/dist/chunk-12345678.js";import("/dist/chunk-00000000.js");' + "a();".repeat(1024),
		"chunk-12345678.js": 'import"/dist/chunk-abcdef01.js";export function a() {}',
		"chunk-abcdef01.js": "export const x = 1;",
		"main.css": "@font-face{font-family:KaTeX_Main;src:url(/dist/fonts/KaTeX_Main-Regular.woff2),url(/dist/fonts/KaTeX_Main-Regular.ttf)}",
		"fonts/KaTeX_Main-Regular.woff2": "math woff2",
		"fonts/KaTeX_Main-Regular.ttf": "math ttf",
		"login.css": ".login{}",
		"fonts/sans.css": 'src: url("/dist/fonts/test.woff2");',
		"app.css": ".test{color:red}".repeat(256),
		"fonts/fonts.css": 'src: url("/dist/fonts/test.woff2");'.repeat(30),
		"fonts/test.woff2": "test font",
		"highlight-worker.js": "onmessage = () => {};",
	};
	for (const [file, content] of Object.entries(sources)) writeFileSync(join(dir, file), content);
	publishAssets(dir, false);
	return sources;
}

describe("static asset delivery", () => {
	test("versions references and preloads only static module dependencies", () => {
		const dir = mkdtempSync(join(tmpdir(), "assets-"));
		try {
			build(dir);
			const html = readFileSync(join(dir, "index.html"), "utf8");
			expect(html).toMatch(/main-[a-f0-9]{16}\.js/);
			expect(html).toMatch(/app-[a-f0-9]{16}\.css/);
			expect(html).toMatch(/highlight-worker-[a-f0-9]{16}\.js/);
			expect([...html.matchAll(/rel="modulepreload" href="([^"]+)"/g)].map(m => m[1]))
				.toEqual(["/dist/chunk-12345678.js", "/dist/chunk-abcdef01.js"]);
			const fonts = html.match(/fonts\/fonts-[\da-f]+\.css/)[0];
			const paths = readFileSync(join(dir, fonts), "utf8").match(/fonts\/test-[\da-f]+\.woff2/g);
			expect(new Set(paths).size).toBe(1);
			expect(html).toMatch(/login-[a-f0-9]{16}\.css/);
			const sans = html.match(/fonts\/sans-[a-f0-9]{16}\.css/)[0];
			expect(readFileSync(join(dir, sans), "utf8")).toContain(paths[0]);
			expect(readFileSync(join(dir, paths[0]), "utf8")).toBe("test font");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("negotiates compression, preserves content types and keeps mutable entries fresh", async () => {
		const dir = mkdtempSync(join(tmpdir(), "delivery-"));
		const sources = build(dir);
		const token = crypto.randomUUID();
		const server = await createManagerServer({ preferredPort: 0, staticDir: dir, token });
		try {
			const get = (path, encoding, extra) => fetch(server.url + path, {
				headers: { "accept-encoding": encoding, ...extra }, decompress: false,
			});
			const home = await get("/", "br");
			expect(home.headers.get("cache-control")).toBe("no-store");
			const html = await home.text();
			const url = html.match(/src="([^"]+)"/)[1];
			const sheet = html.match(/href="(\/dist\/main-[a-f0-9]+\.css)"/)[1];
			const css = await (await get(sheet, "identity")).text();
			const fonts = [...css.matchAll(/url\(([^)]+\.(woff2|ttf))\)/g)];
			expect(fonts.map(match => match[2])).toEqual(["woff2", "ttf"]);
			for (const [, path, format] of fonts) {
				const font = await get(path, "identity");
				expect(font.headers.get("content-type")).toBe(`font/${format}`);
				expect(font.headers.get("cache-control")).toContain("immutable");
				expect(await font.text()).toBe(`math ${format}`);
			}
			for (const [accept, expected] of [["gzip, br", "br"], ["br;q=0.2, gzip", "gzip"], ["br;q=0, *;q=0.5", "gzip"], ["identity", null]]) {
				const res = await get(url, accept);
				expect(res.headers.get("content-type")).toContain("javascript");
				expect(res.headers.get("cache-control")).toContain("immutable");
				expect(res.headers.get("vary")).toBe("Accept-Encoding");
				expect(res.headers.get("content-encoding")).toBe(expected);
				const bytes = Buffer.from(await res.arrayBuffer());
				const body = expected === "br" ? brotliDecompressSync(bytes) : expected ? gunzipSync(bytes) : bytes;
				expect(body.toString()).toBe(sources["main.js"]);
			}
			expect((await get(url, "*;q=0")).status).toBe(406);
			expect((await get(url + ".gz", "gzip")).status).toBe(404);
			const plain = await get("/dist/main.js", "identity");
			expect(plain.headers.get("cache-control")).toContain("no-cache");
			expect(await plain.text()).toBe(sources["main.js"]);
			expect((await get("/dist/main.js", "identity", { "if-none-match": plain.headers.get("etag") })).status).toBe(304);
			expect((await get("/dist/chunk-abcdef01.js", "br")).headers.get("cache-control")).toContain("immutable");
			for (const path of ["/api/bootstrap", "/api/sessions", "/api/instances"]) {
				const res = await get(path, "br", { authorization: "Bearer " + token });
				expect(res.status).toBe(200);
				expect(res.headers.get("cache-control")).toContain("no-store");
			}
		} finally {
			await server.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

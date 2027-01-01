// This path is only for regular files in the built UI, never API responses.
import { statSync } from "node:fs";
import { basename, extname } from "node:path";

const mime = {
	".html": "text/html; charset=utf-8",
	".js": "application/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".svg": "image/svg+xml",
	".woff2": "font/woff2",
	".woff": "font/woff",
	".ttf": "font/ttf",
	".png": "image/png",
	".ico": "image/x-icon",
};

export function encodingQuality(accept) {
	const quality = new Map();
	for (const item of accept.toLowerCase().split(",")) {
		const [name, weight] = item.trim().split(/\s*;\s*q\s*=\s*/);
		const q = weight === undefined ? 1 : Number(weight);
		quality.set(name, q >= 0 && q <= 1 ? q : 0);
	}
	return quality;
}

function representation(file, accept) {
	const quality = encodingQuality(accept);
	const wildcard = quality.get("*");
	const identity = quality.get("identity") ?? (wildcard === 0 ? 0 : 1);
	const variants = [
		["br", ".br", quality.get("br") ?? wildcard ?? 0],
		["gzip", ".gz", quality.get("gzip") ?? wildcard ?? 0],
		["identity", "", quality.has("identity") ? identity : 0],
	].sort((a, b) => b[2] - a[2]);
	for (const [encoding, suffix, q] of variants) {
		if (q > 0 && (!suffix || statSync(file + suffix, { throwIfNoEntry: false })?.isFile())) {
			return { encoding, path: file + suffix };
		}
	}
	return identity ? { encoding: "identity", path: file } : null;
}

export function staticAsset(request, file) {
	const ext = extname(file).toLowerCase();
	if (ext === ".gz" || ext === ".br") return new Response("not found", { status: 404 });
	const headers = { "content-type": mime[ext] ?? "application/octet-stream" };
	if (ext === ".html") {
		headers["cache-control"] = "no-store";
		headers["referrer-policy"] = "no-referrer";
		headers["x-frame-options"] = "DENY";
		return new Response(Bun.file(file), { headers });
	}

	const immutable = /^(?:chunk-[a-z0-9]{8}\.js|.+-[a-f0-9]{16}\.(?:js|css|woff2?|ttf))$/.test(basename(file));
	headers["cache-control"] = immutable ? "public, max-age=31536000, immutable" : "no-cache, must-revalidate";
	if (ext === ".js" || ext === ".css") {
		headers.vary = "Accept-Encoding";
		const variant = representation(file, request.headers.get("accept-encoding") ?? "");
		if (!variant) return new Response(null, { status: 406, headers: { vary: headers.vary } });
		if (variant.encoding !== "identity") headers["content-encoding"] = variant.encoding;
		file = variant.path;
	}
	if (!immutable) {
		const info = statSync(file);
		headers.etag = `W/"${info.ino}-${info.size}-${info.mtimeMs}"`;
		const match = request.headers.get("if-none-match")?.split(/\s*,\s*/);
		if (match?.includes(headers.etag) || match?.includes("*")) return new Response(null, { status: 304, headers });
	}
	return new Response(Bun.file(file), { headers });
}

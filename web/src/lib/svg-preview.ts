// Fenced SVG fragments often rely on the surrounding HTML document for
// their namespace and palette. Supply defaults only in the image copy.
const namespace = "http://www.w3.org/2000/svg";
const palettes = {
	light: "--fg:#1f2937;--surface:#fff;--accent:#4f46e5;--border:#d8dee9;--muted:#606979",
	dark: "--fg:#f3f4f6;--surface:#111827;--accent:#818cf8;--border:#4b5563;--muted:#a7b0c0",
};

export function svgPreview(code: string, dark: boolean) {
	if (code.length > 256 * 1024 || /<!DOCTYPE/i.test(code)) return null;
	let svg = code.trim().replace(/^<\?xml[^?]*\?>\s*/, "");
	let start = 0;
	while (svg.startsWith("<!--", start)) {
		const end = svg.indexOf("-->", start + 4);
		if (end < 0) return null;
		start = end + 3;
		while (/\s/.test(svg.charAt(start))) start++;
	}
	svg = svg.slice(start);
	// Match only the opening tag, respecting '>' inside attribute values.
	const root = /^<svg(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>/.exec(svg);
	if (!root) return null;
	const tag = root[0];
	const selfClosing = tag.endsWith("/>");
	const rest = svg.slice(root[0].length);
	if (selfClosing ? rest.length > 0 : !/<\/svg\s*>$/.test(rest)) return null;
	const label = /\saria-label\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(tag);
	const attrs = /\sxmlns\s*=/.test(tag) ? "" : ` xmlns="${namespace}"`;
	const opening = tag.replace(/^<svg/, "<svg" + attrs);
	const colors = !selfClosing && svg.includes("var(")
		? `<style>:where(:root){${dark ? palettes.dark : palettes.light}}</style>`
		: "";
	// Use this URL only as an img src. No inline SVG, HTML or navigable object.
	return {
		src: "data:image/svg+xml;charset=utf-8," + encodeURIComponent((opening + colors + rest).toWellFormed()),
		alt: label?.[1] || label?.[2] || "SVG 预览",
	};
}

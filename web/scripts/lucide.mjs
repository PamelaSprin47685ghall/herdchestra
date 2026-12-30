// Bun.resolveSync selects Lucide's CommonJS barrel, which initializes every
// icon. Resolve each importer's named exports to the installed ESM icons.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";

function statements(file) {
	return ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest).statements;
}

export function lucideIcons(webRoot) {
	const suffix = ".lucide.js";
	const esm = join(webRoot, "node_modules/lucide-react/dist/esm");
	const icons = new Map();
	for (const node of statements(join(esm, "lucide-react.js"))) {
		if (!ts.isExportDeclaration(node) || !node.moduleSpecifier?.text.startsWith("./icons/")) continue;
		for (const item of node.exportClause?.elements ?? []) {
			if (item.propertyName?.text === "default") icons.set(item.name.text, resolve(esm, node.moduleSpecifier.text));
		}
	}
	return {
		name: "lucide-icons",
		setup(build) {
			build.onResolve({ filter: /^lucide-react$/ }, ({ importer }) => ({ path: importer + suffix, namespace: "lucide-icons" }));
			build.onLoad({ filter: /.*/, namespace: "lucide-icons" }, ({ path }) => {
				const names = new Set();
				for (const node of statements(path.slice(0, -suffix.length))) {
					if (!ts.isImportDeclaration(node) || node.moduleSpecifier.text !== "lucide-react" || node.importClause?.isTypeOnly) continue;
					const bindings = node.importClause?.namedBindings;
					if (!bindings || !ts.isNamedImports(bindings)) throw new Error("Use named Lucide imports in " + path);
					for (const item of bindings.elements) {
						if (!item.isTypeOnly) names.add((item.propertyName ?? item.name).text);
					}
				}
				const contents = [...names].map(name => {
					if (!icons.has(name)) throw new Error("Unknown Lucide icon " + name + " in " + path);
					return `export { default as ${name} } from ${JSON.stringify(icons.get(name))};`;
				}).join("\n");
				return { contents, loader: "js" };
			});
		},
	};
}

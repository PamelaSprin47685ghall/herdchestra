// Resolve paths in the extension process. The web manager may run on another host.
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export function agentDirectory(pi) {
	try {
		const host = pi?.pi;
		const dir = host?.settings?.getAgentDir?.() ?? host?.getAgentDir?.();
		return typeof dir === "string" && isAbsolute(dir) ? resolve(dir) : null;
	} catch {
		return null;
	}
}

function readConfig(dir, global = false) {
	const directory = lstatSync(dir, { throwIfNoEntry: false });
	if (directory && !directory.isDirectory()) throw new Error("unsafe_config");
	let file = join(dir, "config.yml");
	let stat = lstatSync(file, { throwIfNoEntry: false });
	if (global && !stat) {
		const alternate = join(dir, "config.yaml");
		stat = lstatSync(alternate, { throwIfNoEntry: false });
		if (stat) file = alternate;
	}
	if (stat && (!stat.isFile() || stat.size > 1024 * 1024)) throw new Error("unsafe_config");
	const source = stat ? readFileSync(file, "utf8") : "";
	const config = Bun.YAML.parse(source) ?? {};
	if (typeof config !== "object" || Array.isArray(config)) throw new Error("invalid_config");
	return { dir, file, source, config };
}

export function globalConfig(dir) {
	if (!dir || !isAbsolute(dir)) throw new Error("unknown_profile");
	return readConfig(dir, true);
}

export function projectConfig(cwd) {
	if (!isAbsolute(cwd) || resolve(cwd) === homedir()) throw new Error("not_project");
	return readConfig(join(cwd, ".omp"));
}

export function orchestrationEnabled(cwd, agentDir) {
	try {
		const local = projectConfig(cwd).config.herdchestra?.enabled;
		if (typeof local === "boolean") return local;
	} catch { /* A broken or missing project cannot block host startup. */ }
	try {
		return globalConfig(agentDir).config.herdchestra?.enabled !== false;
	} catch {
		return true;
	}
}

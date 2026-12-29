import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { compactModels } from "../domain/snapshot.mjs";
import { globalConfig, projectConfig } from "../../project-config.mjs";
import { recentModels } from "../runtime/recent-models.mjs";
import { agentCatalog, configPatch, configPaths, resolveSettings, validPatch, valuesOf } from "../domain/runtime-settings.mjs";

// OMP also writes block maps for per-agent overrides. Keep untouched rows,
// including ordered model lists, and refuse ambiguous edits on reparse.
function editOverrides(lines, at, indent, before, after) {
	const start = at + 1;
	let end = start;
	while (end < lines.length && (!lines[end].trim() || lines[end].trimStart().startsWith("#") ||
		lines[end].startsWith(indent + " "))) end++;
	const rows = lines.slice(start, end);
	const pad = rows.find(line => /^ +[^ #]/.test(line))?.match(/^ +/)[0] ?? indent + "  ";
	for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
		if (isDeepStrictEqual(before[name], after[name])) continue;
		const index = rows.findIndex(line => line.startsWith(pad + name + ":"));
		const next = pad + name + ": " + JSON.stringify(after[name]);
		if (!Object.hasOwn(before, name)) rows.unshift(next);
		else {
			if (index < 0) throw new Error("complex_yaml");
			const note = rows[index].match(/\s+#.*$/)?.[0] ?? "";
			if (Object.hasOwn(after, name)) rows[index] = next + note;
			else if (note) rows[index] = pad + note.trimStart();
			else rows.splice(index, 1);
		}
	}
	lines.splice(start, end - start, ...rows);
}

// Preserve comments, order and all unrelated YAML byte-for-byte. Only touch
// simple mappings. Verify the parsed result before replacing the original file.
function edit(source, config, path, value) {
	const [group, child] = path;
	const key = child ?? group;
	const lines = source.split(/\r?\n/);
	const eol = source.includes("\r\n") ? "\r\n" : "\n";
	if (lines.at(-1) === "") lines.pop();
	const header = lines.findIndex(line => line.startsWith(group + ":"));
	if (value === null && !Object.hasOwn(config, group)) return source;
	let at = header;
	let indent = "";
	let target = config;
	if (child) {
		if (header === -1) {
			lines.push(group + ":");
			at = lines.length - 1;
		}
		if (!/^[\w]+:\s*(?:#.*)?$/.test(lines[at])) throw new Error("complex_yaml");
		target = config[group] ??= {};
		if (typeof target !== "object" || Array.isArray(target)) throw new Error("complex_yaml");
		const start = ++at;
		while (at < lines.length && /^(?:\s|#|$)/.test(lines[at])) at++;
		const children = lines.slice(start, at);
		indent = children.find(line => /^ +[^ #]/.test(line))?.match(/^ +/)[0] ?? "  ";
		const offset = children.findIndex(line => line.startsWith(indent + key + ":"));
		at = offset < 0 ? -1 : start + offset;
		if (at === -1) at = start;
	}
	if (Object.hasOwn(target, key)) {
		if (at < 0 || !lines[at].startsWith(indent + key + ":")) throw new Error("complex_yaml");
		const block = key === "agentModelOverrides" && /^ *agentModelOverrides:\s*(?:#.*)?$/.test(lines[at]);
		if (block) editOverrides(lines, at, indent, target[key], value ?? {});
		const comment = lines[at].match(/\s+#.*$/)?.[0] ?? "";
		if (value === null) {
			delete target[key];
			if (comment) lines[at] = indent + comment.trimStart();
			else lines.splice(at, 1);
			if (child && !Object.keys(target).length) {
				delete config[group];
				const note = lines[header].match(/#.*$/)?.[0];
				if (note) lines[header] = note;
				else lines.splice(header, 1);
			}
		} else {
			if (!block) lines[at] = indent + key + ": " + JSON.stringify(value) + comment;
			target[key] = value;
		}
	} else if (value !== null) {
		target[key] = value;
		lines.splice(at < 0 ? lines.length : at, 0, indent + key + ": " + JSON.stringify(value));
	}
	const next = lines.join(eol) + eol;
	if (!isDeepStrictEqual(Bun.YAML.parse(next) ?? {}, config)) throw new Error("complex_yaml");
	return next;
}

// Some OMP hosts generate config.yml as canonical JSON. Require a byte-for-byte
// round trip before editing so duplicate keys and nonstandard layouts fail closed.
function editJson(source, config, patch) {
	const eol = source.includes("\r\n") ? "\r\n" : "\n";
	const indent = source.match(/\n([ \t]+)"/)?.[1];
	const stringify = () => JSON.stringify(config, null, indent).replaceAll("\n", eol);
	if (source.trim() !== stringify()) throw new Error("complex_yaml");
	for (const [key, value] of Object.entries(patch)) {
		const [group, child] = configPaths[key];
		const target = child ? (config[group] ??= {}) : config;
		if (typeof target !== "object" || Array.isArray(target)) throw new Error("complex_yaml");
		if (value !== null) target[child ?? group] = value;
		else {
			delete target[child ?? group];
			if (child && !Object.keys(target).length) delete config[group];
		}
	}
	return source.replace(source.trim(), stringify);
}

const revision = (scope, file) => createHash("sha256")
	.update(JSON.stringify([hostname(), scope, file.file, file.source])).digest("hex");

function save(target, patch, check) {
	let next = target.source;
	const config = structuredClone(target.config);
	if (next.trimStart().startsWith("{")) next = editJson(next, config, patch);
	else for (const [key, value] of Object.entries(patch)) next = edit(next, config, configPaths[key], value);
	if (next === target.source) return target;
	if (Buffer.byteLength(next) > 1024 * 1024) throw new Error("complex_yaml");
	mkdirSync(target.dir, { recursive: true, mode: 0o700 });
	const lock = target.file + ".herdchestra-lock";
	const temp = target.file + "." + randomUUID();
	writeFileSync(lock, "", { flag: "wx", mode: 0o600 });
	try {
		check();
		writeFileSync(temp, next, { flag: "wx", mode: 0o600 });
		try {
			renameSync(temp, target.file);
		} catch (error) {
			unlinkSync(temp);
			throw error;
		}
	} finally {
		unlinkSync(lock);
	}
	return { ...target, config, source: next };
}

function profile(adapter) {
	try {
		const file = globalConfig(adapter.agentDirectory?.());
		return { file, values: valuesOf(file.config), version: revision("global", file) };
	} catch (error) {
		throw new Error(error.message === "unknown_profile" ? error.message : "global_config_error");
	}
}

async function settingsWithAgentsTicket(adapter, command) {
	let discovered;
	try {
		const { cwd, id } = adapter.sessionInfo();
		if (!cwd || cwd !== command.payload.directory || id !== command.payload.sessionId) return { ok: false, code: "session_changed" };
		discovered = await adapter.discoverAgents?.(cwd);
	} catch {
		// Other settings and removal of stale overrides remain available offline.
	}
	return readOrSaveSettings(adapter, command, discovered);
}

export function projectSettingsTicket(adapter, command) {
	return command.payload?.includeAgents || command.payload?.patch?.agentModels
		? settingsWithAgentsTicket(adapter, command) : readOrSaveSettings(adapter, command);
}

function readOrSaveSettings(adapter, command, discovered) {
	const { cwd, id } = adapter.sessionInfo();
	const { sessionId, directory, patch, version, scope = "project", parentVersion } = command.payload ?? {};
	if (!cwd || !id || sessionId !== id || directory !== cwd) return { ok: false, code: "session_changed" };
	if (scope !== "global" && scope !== "project") return { ok: false, code: "invalid_setting" };
	const legacy = command.payload.scope === undefined;
	try {
		const global = legacy && !adapter.agentDirectory?.() ? null : profile(adapter);
		const parent = scope === "project" ? global : null;
		const read = () => scope === "global" ? profile(adapter).file : projectConfig(cwd);
		let target = scope === "global" ? global.file : read();
		if (parent && target.dir === parent.file.dir) throw new Error("not_project");
		const check = (current = read()) => {
			if (version !== revision(scope, current) ||
				(!legacy && parent && parentVersion !== profile(adapter).version)) throw new Error("settings_changed");
		};
		let values = valuesOf(target.config, legacy);
		const agents = agentCatalog(discovered, target.config.task?.disabledAgents ?? parent?.file.config.task?.disabledAgents);
		if (command.type === "project.settings.save") {
			check(target);
			const checkModels = patch?.taskModel || patch?.agentModels || (patch?.model && !["last", "omp"].includes(patch.model));
			const models = checkModels ? compactModels(adapter.models()) : [];
			if (!validPatch(patch, models, legacy, agents, values)) return { ok: false, code: "invalid_setting" };
			target = save(target, configPatch(target.config, patch), check);
			values = valuesOf(target.config, legacy);
		}
		const resolved = resolveSettings(values, scope, parent?.values);
		// Older clients use a binary orchestration switch and read the explicit project model.
		if (legacy) {
			values.herdchestra = resolved.effective.herdchestra;
			return { ok: true, settings: { values, version: revision(scope, target), effective: resolved.effective } };
		}
		let recent;
		try {
			recent = recentModels(global.file.dir, cwd);
		} catch {
			// Settings remain editable even if the auxiliary store is unavailable.
			recent = null;
		}
		return { ok: true, settings: {
			agents, recent, scope, host: hostname(), file: target.file, version: revision(scope, target),
			parentVersion: parent?.version, global: parent?.values, values, ...resolved,
		} };
	} catch (error) {
		const code = error.code === "EEXIST" ? "settings_changed" :
			["settings_changed", "complex_yaml", "unknown_profile", "global_config_error", "not_project"].includes(error.message)
				? error.message : scope === "global" ? "global_config_error" : "project_config_error";
		return { ok: false, code };
	}
}

import { asRecord } from "../protocol/guards";
import { argsOf } from "../protocol/tool-view";
import type { ToolExecution } from "../protocol/types";
import type { StepSegment } from "./build-steps";

export interface FileChange {
	action: string;
	source?: string;
	diff?: string;
	before?: string;
	after?: string;
}
export interface ChangedFile {
	path: string;
	relative: string | null;
	changes: FileChange[];
}

function filePath(raw: unknown, cwd: string) {
	if (typeof raw !== "string" || !raw || /^[\w+.-]+:\/\//.test(raw)) return null;
	const prefix = cwd.replace(/\/+$/, "") + "/";
	const local = raw.startsWith("/") ? (cwd && raw.startsWith(prefix) ? raw.slice(prefix.length) : "") : raw;
	const parts = local.split("/").filter(part => part !== ".");
	const relative = parts.every(part => part && part !== ".." && !part.includes("\\")) ? parts.join("/") : null;
	return { path: relative || raw, relative };
}

export function turnFileChanges(segments: readonly StepSegment[], cwd: string): ChangedFile[] {
	const files = new Map<string, ChangedFile>();
	function record(tool: ToolExecution) {
		if (tool.status !== "completed" || tool.isError || (tool.result == null && tool.details == null)) return;
		const result = asRecord(tool.result);
		const details = asRecord(tool.details) ?? asRecord(result?.details);
		if (result?.isError || details?.errorKind || details?.errorText) return;
		if (tool.name === "js" && Array.isArray(details?.innerCalls)) {
			for (const raw of details.innerCalls) {
				const call = asRecord(raw);
				if (call?.isError === false && typeof call.name === "string" && call.name !== "js") {
					record({ id: tool.id, name: call.name, status: "completed", args: call.args, details: call.details, result: call.result ?? call.resultText });
				}
			}
			return;
		}
		if (!["write", "edit", "apply_patch", "ast_edit"].includes(tool.name)) return;
		const args = argsOf(tool);
		const batch = details?.perFileResults;
		const multi = Array.isArray(batch);
		const entries: unknown[] = multi ? batch : [details ?? {}];
		for (const raw of entries) {
			const entry = asRecord(raw);
			if (!entry || entry.errorText || entry.errorKind || entry.isError) continue;
			const callPath = multi ? undefined : args.path ?? args.file_path;
			const target = filePath(entry.move ?? entry.path ?? entry.resolvedPath ?? callPath, cwd);
			if (!target) continue;
			const source = filePath(entry.sourcePath, cwd)?.path;
			const action = entry.move ? "重命名" : entry.op === "create" ? "新建" : entry.op === "delete" ? "删除" : tool.name === "write" ? "写入" : "编辑";
			const diff = typeof entry.diff === "string" && entry.diff.trim() ? entry.diff : undefined;
			const oldText = entry.oldText ?? (!multi && tool.name === "edit" ? args.oldText ?? args.old_string : undefined);
			const newText = entry.newText ?? (!multi && tool.name === "edit" ? args.newText ?? args.new_string : undefined);
			const paired = typeof oldText === "string" && typeof newText === "string";
			if (!diff && paired && oldText === newText && action === "编辑") continue;
			const change: FileChange = { action, source, diff, before: paired ? oldText : undefined, after: paired ? newText : undefined };
			const file = files.get(target.path);
			if (file) file.changes.push(change);
			else files.set(target.path, { ...target, changes: [change] });
		}
	}
	for (const segment of segments) {
		for (const step of segment.steps) if (step.kind === "tool") record(step.tool);
	}
	return [...files.values()];
}

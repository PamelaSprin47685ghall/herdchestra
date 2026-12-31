import { fileURLToPath } from "node:url";
import { FileError } from "./file-policy.mjs";

function requireInput(ok, message, status) {
	if (!ok) throw new FileError(status, message);
}

const folderWorker = fileURLToPath(new URL("./project-folders.py", import.meta.url));
export async function projectFolder(root, action, name, ...options) {
	const child = Bun.spawn(["python3", "-I", "-B", folderWorker, root, action, name, ...options], {
		stdin: "ignore", stdout: "pipe", stderr: "ignore", env: { PATH: process.env.PATH },
	});
	const timer = setTimeout(() => child.kill(), 10000);
	let output;
	try { output = await new Response(child.stdout).json(); }
	finally { clearTimeout(timer); }
	requireInput(await child.exited === 0, "无法访问项目目录", 503);
	requireInput(output.error !== "exists", "同名文件或文件夹已存在，请选择已有文件夹或更换名称。", 409);
	requireInput(output.error !== "denied", "没有此项目目录的访问或创建权限。", 403);
	requireInput(output.error !== "limit", "项目目录中的条目过多。", 413);
	requireInput(output.error !== "missing", "目录不存在或已移动，请重新选择。", 404);
	requireInput(!output.error, "项目文件夹不可用，请刷新后重试。", 409);
	return output;
}

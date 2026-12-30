// Operator settings only. Neither the OMP session nor a browser request grants file access.
import { isAbsolute, relative, resolve, sep, parse } from "node:path";
import { homedir } from "node:os";

export function visible(name) {
	return name && !name.startsWith(".") && !/[\\/:*?"<>|\u0000-\u001f\u007f]/.test(name)
		&& !/[. ]$/.test(name) && !/^(node_modules|__pycache__|id_(rsa|ed25519|dsa|ecdsa)|credentials(\.json)?|secrets?(\..*)?)$/i.test(name)
		&& !/\.(pem|key|p12|pfx|jks|kdbx)$/i.test(name);
}

function directory(path) {
	return typeof path === "string" && isAbsolute(path) && resolve(path) === path &&
		path !== parse(path).root && path !== homedir() &&
		path.slice(parse(path).root.length).split(sep).every(visible);
}

export function filePolicy(env) {
	try {
		const { roots, browser = [], bearer = [] } = JSON.parse(env.HERD_OMP_FILE_ACCESS);
		const socket = env.HERD_OMP_FILE_SOCKET;
		if (!Array.isArray(roots) || !roots.length || !roots.every(directory) ||
			typeof socket !== "string" || !isAbsolute(socket) ||
			![browser, bearer].every(list => Array.isArray(list) &&
				list.every(p => ["browse", "preview", "download", "projects"].includes(p)))) return null;
		return { roots, browser, bearer, socket };
	} catch {
		return null;
	}
}

export function permittedRoot(roots, cwd) {
	if (!directory(cwd)) return;
	return roots.find(root => {
		const child = relative(root, cwd);
		return !isAbsolute(child) && child !== ".." && !child.startsWith(".." + sep);
	});
}

export const fileHeaders = { "cache-control": "private, no-store", "x-content-type-options": "nosniff",
	"content-security-policy": "default-src 'none'; sandbox", "referrer-policy": "no-referrer" };
export const json = (value, status = 200) => Response.json(value, { status, headers: fileHeaders });
export class FileError extends Error {
	constructor(status, message) {
		super(message);
		this.status = status;
	}
}
export const denied = () => new FileError(403, "只允许访问已授权工作目录内的普通文件和文件夹。");
export const changed = () => new FileError(409, "会话、目录或文件已变化，请刷新后重试。");
export const tooMany = () => new FileError(413, "文件过多或过大，请选择较小的范围。");
export const failure = error => error instanceof FileError ? json({ message: error.message }, error.status)
	: json({ message: "文件服务不可用，请稍后重试。" }, 503);

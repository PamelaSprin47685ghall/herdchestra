// OS user permissions are the security boundary. Keep basic filename sanity checks only.
const FORBIDDEN_CHARS = /[\\/:*?"<>|]/;

function hasControlChar(name) {
	for (let i = 0; i < name.length; i++) {
		const code = name.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) return true;
	}
	return false;
}

export function visible(name) {
	return Boolean(name) && !FORBIDDEN_CHARS.test(name) && !hasControlChar(name) && !/[. ]$/.test(name);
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
export const denied = () => new FileError(403, "只允许访问当前用户有权访问的普通文件和文件夹。");
export const changed = () => new FileError(409, "会话、目录或文件已变化，请刷新后重试。");
export const tooMany = () => new FileError(413, "文件过多或过大，请选择较小的范围。");
export const failure = error => error instanceof FileError ? json({ message: error.message }, error.status)
	: json({ message: "文件服务不可用，请稍后重试。" }, 503);

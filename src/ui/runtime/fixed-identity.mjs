// Fixed mode keeps one cloud secret and one pairing PIN per machine.
// The relay maps the secret to the nine-digit route, so the file is the
// only source of both public codes. Never rewrite an existing file.
import { randomBytes, randomInt } from "node:crypto";
import { link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const SECRET = /^[A-Za-z0-9_-]{43}$/;
const PIN = /^[1-9]\d{8}$/;

function parse(text, path) {
	let data;
	try {
		data = JSON.parse(text);
	} catch {
		throw new Error(`固定模式身份文件不是有效的 JSON：${path}`);
	}
	if (!SECRET.test(data?.secret) || !PIN.test(data?.pin)) {
		throw new Error(`固定模式身份文件格式无效（secret 须为 43 位 base64url，pin 须为首位非零的 9 位数字）：${path}`);
	}
	return { secret: data.secret, pin: data.pin };
}

export async function loadFixedIdentity(directory) {
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const path = join(directory, "fixed.json");
	try {
		return parse(await readFile(path, "utf8"), path);
	} catch (error) {
		if (error?.code !== "ENOENT") throw error;
	}
	const identity = {
		secret: randomBytes(32).toString("base64url"),
		pin: String(randomInt(100_000_000, 1_000_000_000)),
	};
	// link() fails if another start created the file first; that file wins.
	const draft = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	await writeFile(draft, JSON.stringify(identity) + "\n", { mode: 0o600, flag: "wx" });
	try {
		await link(draft, path);
		return identity;
	} catch (error) {
		if (error?.code !== "EEXIST") throw error;
		return parse(await readFile(path, "utf8"), path);
	} finally {
		await rm(draft, { force: true });
	}
}

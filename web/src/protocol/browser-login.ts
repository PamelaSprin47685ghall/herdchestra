import { forgetLegacy, rememberLegacy } from "./legacy-credential";

export type Credential = { kind: "token" | "pair"; value: string };
const OLD_KEY = "herd.omp-ui.token";
const browser = { "X-Herd-Browser": "1" };

function fromUrl(url: URL): Credential | null {
	const pair = new URLSearchParams(url.hash.slice(1)).get("pair");
	const token = url.searchParams.get("token");
	if (pair) return { kind: "pair", value: pair };
	return token ? { kind: "token", value: token } : null;
}

export function parseCredential(input: string, numeric: boolean): Credential {
	const value = input.trim();
	if (numeric) {
		const code = value.replace(/[\s-]/g, "");
		if (!/^\d{6}$/.test(code)) throw new Error("请输入 6 位数字配对码。");
		return { kind: "pair", value: code };
	}
	if (/^https?:\/\//i.test(value)) {
		let parsed;
		try { parsed = fromUrl(new URL(value)); }
		catch { throw new Error("请检查登录链接是否完整。"); }
		if (parsed) return parsed;
		throw new Error("链接中没有登录凭据，请复制 /web 给出的完整链接。");
	}
	if (!value) throw new Error("请粘贴登录链接或 token。");
	return { kind: "token", value };
}

export function initialCredential(): Credential | null {
	const url = new URL(location.href);
	const credential = fromUrl(url);
	if (credential) {
		url.searchParams.delete("token");
		if (credential.kind === "pair") url.hash = "";
		history.replaceState(history.state, "", url.pathname + url.search + url.hash);
		return credential;
	}
	try {
		const value = sessionStorage.getItem(OLD_KEY);
		return value ? { kind: "token", value } : null;
	} catch { return null; }
}

export function legacyStorage(value: string | null) {
	try {
		if (value) sessionStorage.setItem(OLD_KEY, value);
		else sessionStorage.removeItem(OLD_KEY);
	} catch { /* Private browsing can disable storage. */ }
}

async function call(path: string, options: RequestInit = {}) {
	try {
		return await fetch(path, {
			cache: "no-store", redirect: "error", signal: AbortSignal.timeout(10000), ...options,
		});
	} catch {
		throw new Error("暂时连不上工作台，请检查网络后重试。");
	}
}

export type LoginChecks = Promise<[PromiseSettledResult<Response>, PromiseSettledResult<Response>]>;
export type LoginSession = { token: string | null; instances: unknown[] };

async function readSession(response: Response, token: string | null): Promise<LoginSession | null> {
	if (response.status === 401) return null;
	if (!response.ok) throw new Error("工作台暂时不可用，请稍后重试。");
	const data = await response.json();
	return { token, instances: Array.isArray(data?.instances) ? data.instances : [] };
}

export async function checkLogin(checks: LoginChecks) {
	const [health, login] = await checks;
	if (health.status === "rejected") throw new Error("暂时连不上工作台，请检查网络后重试。");
	if (!health.value.ok) throw new Error("管理器暂时不可用，请稍后重试。");
	const modern = (await health.value.json()).browserLogin === true;
	if (!modern) return { modern, session: null };
	if (login.status === "rejected") throw new Error("暂时连不上工作台，请检查网络后重试。");
	return { modern, session: await readSession(login.value, null) };
}

export async function signIn(credential: Credential, modern: boolean, remember: boolean | null) {
	const { kind, value } = credential;
	if (!modern && kind === "pair") throw new Error("当前管理器只支持登录链接或 token。");
	const headers: Record<string, string> = { ...browser };
	if (kind === "pair") headers["X-Herd-Pair"] = value;
	else headers.Authorization = "Bearer " + value;
	if (remember) headers["X-Herd-Remember"] = "1";
	const response = await call(modern ? "/api/browser/login" : "/api/bootstrap", {
		headers, method: modern ? "POST" : "GET",
	});
	if (response.status === 401) {
		legacyStorage(null);
		if (!modern && remember === null) await forgetLegacy().catch(() => {});
		throw new Error(kind === "pair" ? "配对码有误或已失效，请核对或重新运行 /web。" : "登录凭据无效，请重新运行 /web。");
	}
	if (!response.ok) throw new Error("登录未完成，请稍后重试。");
	const session = modern
		? await readSession(await call("/api/bootstrap", { headers: browser }), null)
		: await readSession(response, value);
	if (!session) throw new Error("请允许此网站使用 Cookie，再运行 /web 获取新码。");
	if (!modern && remember === true) {
		try {
			await rememberLegacy(value);
		} catch {
			throw new Error("此浏览器无法保存凭据，请取消勾选后重试。");
		}
	} else if (modern || remember === false) {
		await forgetLegacy().catch(() => {});
	}
	legacyStorage(remember ? null : session.token);
	return session;
}

export async function signOut(modern: boolean) {
	legacyStorage(null);
	if (!modern && typeof indexedDB !== "undefined") {
		try { await forgetLegacy(); }
		catch { throw new Error("无法清除登录凭据，请在浏览器设置中清除此站点的数据。"); }
	}
	if (modern) {
		const response = await call("/api/browser/logout", { method: "POST", headers: browser });
		if (!response.ok) throw new Error("退出未完成，请重试。");
	}
}

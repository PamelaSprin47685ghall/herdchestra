import { forgetLegacy, rememberLegacy } from "./legacy-credential";

export type Credential = { kind: "token" | "lan-pin" | "cloud-pin" | "cloud-link"; value: string };
const OLD_KEY = "herd.omp-ui.token";
const browser = { "X-Herd-Browser": "1" };

function fromUrl(url: URL): Credential | null {
	const token = url.searchParams.get("token");
	return token ? { kind: "token", value: token } : null;
}

export function parseCredential(input: string): Credential {
	const value = input.trim();
	if (/^https?:\/\//i.test(value)) {
		let parsed;
		try { parsed = fromUrl(new URL(value)); }
		catch { throw new Error("请检查登录链接是否完整。"); }
		if (parsed) return parsed;
		throw new Error("链接中没有访问 token。上云地址请直接在浏览器打开。");
	}
	if (!value) throw new Error("请粘贴登录链接或 token。");
	return { kind: "token", value };
}

export function initialCredential(): Credential | null {
	const url = new URL(location.href);
	const credential = fromUrl(url);
	const obsoleteFragment = new URLSearchParams(url.hash.slice(1)).has("pair");
	if (url.searchParams.has("token") || obsoleteFragment) {
		url.searchParams.delete("token");
		if (obsoleteFragment) url.hash = "";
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
	const capabilities = await health.value.json();
	const modern = capabilities.browserLogin === true;
	if (!modern) return { modern, localAccess: false, lanAccess: false, cloudAccess: false, session: null };
	if (login.status === "rejected") throw new Error("暂时连不上工作台，请检查网络后重试。");
	const localAccess = capabilities.localAccess === true;
	const lanAccess = !localAccess && capabilities.lanAccess === true;
	const cloudAccess = !localAccess && !lanAccess && capabilities.cloudAccess === true;
	return { modern, localAccess, lanAccess, cloudAccess, session: await readSession(login.value, null) };
}

export async function signIn(credential: Credential, modern: boolean, remember: boolean | null) {
	const { value } = credential;
	const pin = credential.kind === "lan-pin" || credential.kind === "cloud-pin";
	const headers: Record<string, string> = { ...browser };
	if (credential.kind === "cloud-link") {
		if (!modern || !/^[A-Za-z0-9_-]{43}$/.test(value)) throw new Error("登录链接无效，请在电脑上输入 /web 获取新链接。");
		headers["X-Herd-Cloud-Pair"] = value;
	} else if (pin) {
		if (!modern || !/^\d{9}$/.test(value)) throw new Error("请输入 9 位数字 PIN。");
		headers["X-Herd-Pin"] = value;
	} else {
		headers.Authorization = "Bearer " + value;
		if (remember) headers["X-Herd-Remember"] = "1";
	}
	const response = await call(modern ? "/api/browser/login" : "/api/bootstrap", {
		headers, method: modern ? "POST" : "GET",
	});
	if (pin && response.status === 429) {
		const seconds = Number(response.headers.get("Retry-After"));
		const wait = Number.isSafeInteger(seconds) && seconds > 0 ? `${seconds} 秒后` : "稍后";
		throw new Error(`尝试次数过多，请${wait}再试。`);
	}
	if (response.status === 401) {
		if (credential.kind === "cloud-link") throw new Error("登录链接已失效，请在电脑上输入 /web 获取新链接或 PIN。");
		if (credential.kind === "cloud-pin") throw new Error("一次性 PIN 错误或已失效。请在电脑上输入 /web 获取新码。");
		if (pin) throw new Error("PIN 错误或已更换。请在电脑上输入 /web lan 查看当前 PIN。");
		legacyStorage(null);
		if (!modern && remember === null) await forgetLegacy().catch(() => {});
		throw new Error("登录凭据无效，请核对登录链接或访问 token。");
	}
	if (!response.ok) throw new Error("登录未完成，请稍后重试。");
	const session = modern
		? await readSession(await call("/api/bootstrap", { headers: browser }), null)
		: await readSession(response, value);
	if (!session) throw new Error("请允许此网站使用 Cookie 后重试。");
	if (pin || credential.kind === "cloud-link") return session;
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

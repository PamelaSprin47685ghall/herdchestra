// Pure synchronous manager URL, token, and lifecycle configuration resolver.
//
// Ticket Station Method (AGENTS.md §2.1 & §3):
// - Zero async/await, zero disk/network/process I/O.
// - Two primary env vars: HERD_OMP_UI_URL (default http://127.0.0.1:37421)
//   and HERD_OMP_UI_TOKEN (required for non-loopback bind or remote client URL).
// - Keeps legacy fallbacks for OMP_UI_PORT and OMP_UI_TOKEN.

import { isIPv4 } from "node:net";

export const DEFAULT_MANAGER_PORT = 37421;
export const DEFAULT_MANAGER_URL = `http://127.0.0.1:${DEFAULT_MANAGER_PORT}`;

export function isLoopbackHost(hostname) {
	if (typeof hostname !== "string") return false;
	const normalized = hostname.trim().toLowerCase();
	if (normalized === "localhost" || normalized === "::1" || normalized === "[::1]") return true;
	return normalized.startsWith("127.") && isIPv4(normalized);
}

export function formatHostForUrl(hostname) {
	const value = String(hostname ?? "127.0.0.1").trim();
	if (value.includes(":") && !value.startsWith("[")) return `[${value}]`;
	return value;
}

export function parseManagerUrl(raw) {
	if (typeof raw !== "string" || !raw.trim()) {
		throw new Error("HERD_OMP_UI_URL 必须是非空的 http:// 或 https:// 地址。");
	}
	let parsed;
	try {
		parsed = new URL(raw.trim());
	} catch {
		throw new Error(`HERD_OMP_UI_URL 格式无效：${raw}`);
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error(`HERD_OMP_UI_URL 仅支持 http:// 或 https:// 协议，当前为：${parsed.protocol}`);
	}
	const defaultPort = parsed.protocol === "https:" ? 443 : 80;
	const rawPort = parsed.port ? Number(parsed.port) : defaultPort;
	if (!Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535) {
		throw new Error(`HERD_OMP_UI_URL 端口无效：${parsed.port}`);
	}
	const hostname = parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]")
		? parsed.hostname.slice(1, -1)
		: parsed.hostname;
	const origin = `${parsed.protocol}//${formatHostForUrl(hostname)}:${rawPort}`;
	return {
		url: origin,
		hostname,
		port: rawPort,
		protocol: parsed.protocol,
		isLoopback: isLoopbackHost(hostname),
	};
}

function parsePortValue(value, label) {
	const port = Number(value);
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		throw new Error(`${label} 必须是 1..65535 之间的整数，当前为：${String(value)}`);
	}
	return port;
}

export function resolveManagerConfig({
	env = process.env,
	launchContext = null,
	forManager = false,
} = {}) {
	const envUrl = typeof env?.HERD_OMP_UI_URL === "string" ? env.HERD_OMP_UI_URL.trim() : "";
	const ctxUrl = typeof launchContext?.url === "string" ? launchContext.url.trim() : "";

	let parsed;
	if (ctxUrl) {
		parsed = parseManagerUrl(ctxUrl);
	} else if (envUrl) {
		parsed = parseManagerUrl(envUrl);
	} else if (launchContext?.port !== undefined && launchContext?.port !== null) {
		const port = parsePortValue(launchContext.port, "launchContext.port");
		parsed = parseManagerUrl(`http://127.0.0.1:${port}`);
	} else {
		const rawPort = env?.HERD_OMP_UI_PORT ?? env?.OMP_UI_PORT;
		const port =
			rawPort !== undefined && String(rawPort).trim() !== ""
				? parsePortValue(rawPort, "OMP_UI_PORT")
				: DEFAULT_MANAGER_PORT;
		parsed = parseManagerUrl(`http://127.0.0.1:${port}`);
	}

	const rawToken =
		launchContext?.token ?? env?.HERD_OMP_UI_TOKEN ?? env?.OMP_UI_TOKEN ?? null;
	const token = typeof rawToken === "string" && rawToken.trim() ? rawToken.trim() : null;

	if (!parsed.isLoopback && !token) {
		throw new Error(
			forManager
				? `非回环地址监听（${parsed.hostname}）必须显式设置 HERD_OMP_UI_TOKEN。`
				: `连接远端 Web 管理器（${parsed.url}）必须显式设置 HERD_OMP_UI_TOKEN。`,
		);
	}

	const autoSpawn = !forManager && !ctxUrl && !envUrl && parsed.isLoopback;

	return {
		...parsed,
		managerUrl: parsed.url,
		token,
		autoSpawn,
	};
}

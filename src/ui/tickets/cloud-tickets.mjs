import { fileURLToPath } from "node:url";
import { access, constants } from "node:fs/promises";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { PHONE_COOKIE, readCookie } from "../runtime/browser-auth.mjs";

const uplink = fileURLToPath(new URL("../../cloud/uplink.mjs", import.meta.url));

// Only the dedicated TLS listener points at this ephemeral loopback port.
// A Host supplied to the normal manager listener never grants a login.
function phoneHandler({ station, signal, handle, sessions }) {
	signal.addEventListener("abort", sessions.closePhones, { once: true });
	return async (request, server) => {
		const { url: expected } = station.snapshot();
		const url = new URL(request.url);
		const { pathname, host } = url;
		if (signal.aborted || `https://${host}` !== expected || request.headers.get("host") !== host) {
			return new Response(null, { status: 421 });
		}
		const origin = request.headers.get("origin");
		if ((origin && origin !== expected) || request.headers.has("authorization") || url.searchParams.has("token")) {
			return new Response(null, { status: 403 });
		}
		if (pathname === "/api/cloud" || pathname.startsWith("/agent") ||
			pathname.startsWith("/api/manager/") || pathname === "/api/browser/pair" || pathname === "/api/browser/login") {
			return new Response(null, { status: 404 });
		}
		const response = await handle(request, server);
		if (request.method !== "GET" || (pathname !== "/" && pathname !== "/index.html") || !response.ok) return response;
		if (signal.aborted || station.snapshot().url !== expected) return new Response(null, { status: 410 });
		const current = readCookie(request, PHONE_COOKIE);
		const id = sessions.openPhone(current, host);
		if (current !== id) response.headers.set("set-cookie", `${PHONE_COOKIE}=${id}; HttpOnly; Secure; SameSite=Strict; Path=/`);
		return response;
	};
}

export async function cloudTicket({ station, signal, env, handle, sessions }) {
	const fail = message => station.reconcile(signal, { state: "error", message });
	let server, child;
	function stop() {
		child?.stdin.end();
		child?.kill();
		if (server) void server.stop(true).catch(error => console.error("cloud-stop", error));
	}
	try {
		const { HERD_CLOUD_CERT: cert, HERD_CLOUD_KEY: key } = env;
		const token = env.HERD_CLOUD_TOKEN?.trim();
		const childEnv = {};
		for (const name of ["PATH", "SystemRoot", "NODE_EXTRA_CA_CERTS", "HERD_CLOUD_URL", "HERD_CLOUD_DOMAIN"]) {
			if (env[name]) childEnv[name] = env[name];
		}
		if (token || cert || key) {
			if (!token || !cert || !key) return fail("自托管模式须同时配置 HERD_CLOUD_TOKEN、HERD_CLOUD_CERT 和 HERD_CLOUD_KEY。");
			try {
				await Promise.all([access(cert, constants.R_OK), access(key, constants.R_OK)]);
			} catch {
				return fail("无法读取自托管证书或私钥，请检查 HERD_CLOUD_CERT 和 HERD_CLOUD_KEY。");
			}
			Object.assign(childEnv, { HERD_CLOUD_TOKEN: token, HERD_CLOUD_CERT: cert, HERD_CLOUD_KEY: key });
		}
		if (signal.aborted) return;
		signal.addEventListener("abort", stop, { once: true });
		server = Bun.serve({
			hostname: "127.0.0.1", port: 0,
			fetch: phoneHandler({ station, signal, handle, sessions }),
		});
		// Reuse the manager's runtime, including the Bun bundled with OMP.
		child = Bun.spawn([process.execPath, "--no-env-file", uplink, String(server.port)], {
			env: { ...childEnv, BUN_BE_BUN: "1" },
			stdin: "pipe", stdout: "pipe", stderr: "inherit",
		});
		const lines = createInterface({ input: Readable.fromWeb(child.stdout) });
		for await (const line of lines) {
			if (signal.aborted) return;
			station.reconcile(signal, JSON.parse(line));
		}
		await child.exited;
		if (!signal.aborted) fail("上云进程已退出，请检查 Bun 版本和网络配置。");
	} catch {
		if (!signal.aborted) fail("无法启动上云进程，请检查 Bun 版本和管理器配置。");
	}
}

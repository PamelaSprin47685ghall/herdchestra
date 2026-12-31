// The manager starts this helper only for the lifetime of one mapping.
// Closing the manager's stdin pipe also tears down an orphaned helper.
import { randomBytes } from "node:crypto";
import { request } from "node:https";
import { connect } from "node:net";
import { Fetch, io } from "socket.io-client";
import { openEndpoint } from "./endpoint.mjs";
import { bridge, VIDEO_TYPE } from "./video.mjs";

function report(state, detail = {}) {
	process.stdout.write(JSON.stringify({ state, ...detail }) + "\n");
}

function serveStream(base, id, accept, signal) {
	if (signal.aborted || typeof id !== "string" || !/^[\w-]{43}$/.test(id)) return;
	const req = request(new URL(`/live/${id}.ts`, base), {
		method: "POST", agent: false, signal,
		headers: { "content-type": VIDEO_TYPE, "transfer-encoding": "chunked", connection: "keep-alive" },
	});
	req.once("error", () => req.destroy());
	req.setTimeout(15000, () => req.destroy());
	req.once("response", res => {
		if (signal.aborted || res.statusCode !== 200 || res.headers["content-type"] !== VIDEO_TYPE ||
			res.headers["transfer-encoding"] !== "chunked") return req.destroy();
		req.setTimeout(180000);
		try {
			bridge(accept(id), res, req);
		} catch {
			req.destroy();
		}
	});
	// The relay has the first bytes (ClientHello), so do not wait for a body.
	req.flushHeaders();
}

async function start() {
	const env = process.env;
	const base = new URL(env.HERD_CLOUD_URL || "https://herd.kw92.cyou:9443");
	if (base.protocol !== "https:" || base.origin + "/" !== base.href) throw new Error("Invalid uplink");
	const domain = env.HERD_CLOUD_DOMAIN || "herd.kw92.cyou";
	const targetPort = Number(process.argv[2]);
	const local = Boolean(env.HERD_CLOUD_KEY && env.HERD_CLOUD_CERT);
	// Fixed mode supplies a stored secret: the relay maps it to the same route.
	const secret = env.HERD_CLOUD_SECRET ?? randomBytes(32).toString("base64url");
	if (!/^[A-Za-z0-9_-]{43}$/.test(secret)) return report("error", { message: "固定模式的上云密钥无效，请检查 fixed.json。" });
	let keylessEndpoint;
	if (!local) {
		try {
			({ keylessEndpoint } = await import("./keyless.mjs"));
		} catch {
			return report("error", { message: "缺少 Keyless TLS 支持。请更新完整的工作台包，或在源码根目录执行 BUN_BE_BUN=1 omp install --frozen-lockfile。" });
		}
	}
	const control = io(base.origin, {
		transports: [Fetch], upgrade: false, timeout: 10000,
		auth: { ...(local ? { token: env.HERD_CLOUD_TOKEN } : {}), secret },
		reconnectionDelay: 1000, reconnectionDelayMax: 15000,
	});
	let current;
	function retire() {
		current?.abort();
		current = undefined;
	}
	function stop(message) {
		retire();
		control.disconnect();
		if (message) report("error", { message });
		process.stdin.destroy();
	}
	process.stdin.on("end", () => stop()).resume();
	process.once("SIGTERM", () => stop());
	control.on("connect_error", error => {
		if (error.message === "Rate limited") {
			const ms = Number(error.data?.retryAfterMs);
			const when = Number.isFinite(ms) && ms > 0 ? `${Math.ceil(ms / 1000)} 秒后` : "稍后";
			return stop(`此网络申请访问码过于频繁，请${when}重试。`);
		}
		if (!control.active) stop(local ? "总服务器拒绝注册，请检查上云令牌。" : "总服务器暂时无法分配访问码，请稍后重试。");
		else report("reconnecting", { message: "无法连接总服务器，正在重试。" });
	});
	control.on("disconnect", reason => {
		retire();
		if (reason === "io server disconnect") stop("上云连接已被总服务器关闭。");
		else if (control.active) report("reconnecting");
	});
	control.on("lease", payload => {
		const { code, hostname } = payload ?? {};
		if (!/^\d{9}$/.test(code) || hostname !== `${code}.${domain}`) return stop("总服务器返回了不匹配的域名。");
		retire();
		current = new AbortController();
		const { signal } = current;
		async function activate() {
			if (!local) {
				return keylessEndpoint({ hostname, cert: payload.cert, targetPort, signal, control });
			}
			const endpoint = await openEndpoint({
				hostname, env, targetPort, signal,
				onExpired: () => stop("本机 HTTPS 证书已过期，请更新证书后重新上云。"),
			});
			await endpoint.ready;
			return () => connect({ host: "127.0.0.1", port: endpoint.port(), allowHalfOpen: true });
		}
		const ready = activate().then(open => {
			if (!signal.aborted) report("online", { url: `https://${hostname}` });
			return open;
		}).catch(() => {
			if (!signal.aborted) stop(local ? "无法启用本机 HTTPS，请检查本机通配证书、有效期和私钥。" : "无法启用 Keyless TLS，请检查应用安装和服务端证书。");
		});
		// On reconnect a phone can already know the PIN. A stream may even
		// arrive in the same polling response as the new lease.
		const accept = ({ id }) => {
			void ready.then(open => {
				if (open && !signal.aborted) serveStream(base, id, open, signal);
			});
		};
		control.on("stream", accept);
		signal.addEventListener("abort", () => control.off("stream", accept), { once: true });
	});
}

try {
	await start();
} catch {
	report("error", { message: "请检查 HERD_CLOUD_URL，应为总服务器的 HTTPS 地址。" });
}

import qrcode from "qrcode-generator";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { isLoopbackHost } from "../domain/manager-config.mjs";

const info = message => ({ message, level: "info" });
const warn = message => ({ message, level: "warning" });
const unavailable = "当前没有可用的主会话，请在运行 omp 的终端主会话中输入 /web。";
const disconnected = "管理器连接已断开或会话已切换，请在当前主会话中重试。";

function cloudAddress(snapshot) {
	// Never print manager credentials, an old PIN from a pending state, or an arbitrary URL.
	const match = typeof snapshot.url === "string" && /^https:\/\/(\d{9})\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}\/?$/i.exec(snapshot.url);
	if (snapshot.state !== "online" || snapshot.enabled !== true || !match ||
		typeof snapshot.phonePin !== "string" || !/^\d{9}$/.test(snapshot.phonePin) || snapshot.phonePin === match[1]) {
		return warn("未取得独立的九位 PIN 和地址，请检查管理器版本或在本机重试 /web。");
	}
	const { phoneLink } = snapshot;
	const url = new URL(snapshot.url);
	const prefix = url.origin + "/#pair=";
	if (typeof phoneLink !== "string" || !phoneLink.startsWith(prefix) ||
		!/^[A-Za-z0-9_-]{43}$/.test(phoneLink.slice(prefix.length))) {
		return warn("未取得有效的登录链接，请更新管理器并重试 /web。");
	}
	const qr = qrcode(0, "M");
	qr.addData(phoneLink);
	qr.make();
	return info([
		"扫码或打开一次性链接登录，请勿转发或截图。",
		qr.createASCII(1, 4), phoneLink,
		`手动登录  ${url.origin}/`, `一次性 PIN  ${snapshot.phonePin}`,
		"两种方式共用一次机会，2 分钟有效。/web 换码，/web off 撤销。",
	].join("\n"));
}

function lanAddress(lan) {
	// Only print bare HTTP origins on the manager's listening interfaces.
	const urls = Array.isArray(lan?.urls) ? lan.urls.filter(value => {
		const url = typeof value === "string" && URL.parse(value);
		return url && url.protocol === "http:" && (value === url.origin || value === `${url.origin}/`) &&
			isIP(url.hostname.replace(/^\[|\]$/g, ""));
	}) : [];
	if (!urls.length) return warn("未发现可用的局域网地址，请检查本机网络和局域网监听设置。");
	if (typeof lan.pin !== "string" || !/^\d{9}$/.test(lan.pin)) return warn("未取得有效的局域网九位 PIN，请重试 /web lan。");
	return info(`局域网地址\n${urls.join("\n")}\nPIN  ${lan.pin}\n其他设备打开地址后输入 PIN。仅在可信局域网使用 HTTP。`);
}

export async function webCommandTicket(action, getStatus, cancel, timeoutMs) {
	if (action !== "" && action !== "lan" && action !== "off") {
		return warn("用法：/web 上云并显示九位 PIN，/web lan 仅查看局域网地址和 PIN，/web off 关闭上云。");
	}
	const deadline = AbortSignal.timeout(timeoutMs);
	const signal = cancel ? AbortSignal.any([cancel, deadline]) : deadline;
	try {
		signal.throwIfAborted();
		let status = getStatus?.();
		const binding = status?.binding;
		while (status?.starting && !status.url) {
			await delay(100, undefined, { signal });
			status = getStatus();
			if (status?.binding !== binding) return warn(disconnected);
		}
		if (!status?.url) {
			const reason = status?.reason || unavailable;
			return warn(`Herdchestra Web 暂不可用：${/https?:\/\/|token=|bearer\s/i.test(reason) ? disconnected : reason}`);
		}
		const managerUrl = status.url;
		const target = new URL(managerUrl);
		if (action === "lan" && !isLoopbackHost(target.hostname)) return warn("请在管理器所在电脑的本机主会话中输入 /web lan。");
		const token = target.searchParams.get("token");
		if (!token || !["http:", "https:"].includes(target.protocol)) return warn("缺少管理器授权，请重新连接工作台。");
		const endpoint = new URL("/api/cloud", target);
		const headers = { Authorization: `Bearer ${token}` };
		const connected = () => {
			const current = getStatus();
			return current?.binding === binding && current?.url === managerUrl;
		};
		// Mutate once. Polling only observes the shared tray/browser state, so a
		// concurrent shutdown can never turn into another activation.
		let request = action === "lan" ? { headers } : {
			method: "POST", headers: { ...headers, "Content-Type": "application/json" },
			body: JSON.stringify({ enabled: action !== "off" }),
		};
		for (;;) {
			const response = await fetch(endpoint, { ...request, signal, redirect: "error", cache: "no-store" });
			if (response.status === 404) return warn("当前管理器不支持此命令，请更新并重启管理器。");
			if (response.status === 401 || response.status === 403) return warn("管理器授权失败，请重新连接工作台。");
			if (!response.ok) return warn("管理器未能完成请求，请检查工作台状态后重试。");
			const data = await response.json();
			signal.throwIfAborted();
			if (!connected()) return warn(disconnected);
			if (action === "lan") return lanAddress(data.lan);
			if (action === "off") return data.state === "off" && data.enabled === false
				? info("已关闭上云，原地址已失效。") : warn("未能确认已关闭上云，请在本机工作台检查状态。");
			if (data.state === "off") return warn("上云已关闭，未生成可用地址。");
			if (data.state === "error") {
				const limit = /^此网络申请访问码过于频繁，请(?:稍后|\d+ 秒后)重试。$/.test(data.message);
				return warn(limit ? data.message : "上云失败，请在本机工作台的「远程访问」中查看原因。");
			}
			if (!["connecting", "reconnecting"].includes(data.state)) return cloudAddress(data);
			await delay(250, undefined, { signal });
			if (!connected()) return warn(disconnected);
			request = { headers };
		}
	} catch {
		const hint = action === "" ? "上云可能仍在进行，输入 /web 查看或 /web off 关闭。" : "请在本机工作台确认状态后重试。";
		if (cancel?.aborted) return warn(`已取消等待。${hint}`);
		if (deadline.aborted) return warn(`等待管理器响应超时。${hint}`);
		return warn(`连接管理器失败。${hint}`);
	}
}

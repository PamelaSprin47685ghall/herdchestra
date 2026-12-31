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
		return warn("未取得独立的九位 PIN 和地址，请检查管理器版本或在本机重试 /web wan。");
	}
	const { phoneLink } = snapshot;
	const url = new URL(snapshot.url);
	if (phoneLink !== url.origin + "/#pair=" + snapshot.phonePin) {
		return warn("未取得有效的登录链接，请更新管理器并重试 /web wan。");
	}
	const qr = qrcode(0, "M");
	qr.addData(phoneLink);
	qr.make();
	const fixed = snapshot.fixed === true;
	return info([
		fixed ? "扫码或打开登录链接登录，请勿转发或截图。" : "扫码或打开一次性链接登录，请勿转发或截图。",
		qr.createASCII(1, 4), phoneLink,
		`手动登录  ${url.origin}/`, `${fixed ? "固定" : "一次性"} PIN  ${snapshot.phonePin}`,
		fixed
			? "固定模式：地址和 PIN 在重启后保持不变，可供多台设备重复使用。/web wan off 或 /web off 暂停公网访问，直到管理器重启。"
			: "链接包含同一个九位 PIN，2 分钟内仅可使用一次。/web wan 换码，/web wan off 或 /web off 撤销。",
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
	const links = urls.map(origin => `${origin}/#pair=${lan.pin}`);
	return info(`局域网登录链接\n${links.join("\n")}\n手动登录  ${urls.join(" / ")}\nPIN  ${lan.pin}\n仅在可信局域网使用 HTTP，请勿转发或截图。`);
}

export async function webCommandTicket(action, getStatus, cancel, timeoutMs) {
	const normalized = action.replace(/\s+/g, " ").trim();
	if (!["lan", "lan off", "wan", "wan off", "off"].includes(normalized)) {
		return warn("用法：/web lan 开启局域网并打印配对 URL，/web lan off 关闭局域网，/web wan 开启上云并打印云 URL，/web wan off 关闭上云，/web off 全部关闭。");
	}
	const isLan = normalized === "lan" || normalized === "lan off";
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
		if (isLan && !isLoopbackHost(target.hostname)) return warn(`请在管理器所在电脑的本机主会话中输入 /web ${normalized}。`);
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
		const body = normalized === "lan" ? { lanEnabled: true }
			: normalized === "lan off" ? { lanEnabled: false }
			: normalized === "wan" ? { enabled: true }
			: normalized === "wan off" ? { enabled: false }
			: { enabled: false, lanEnabled: false };
		let request = {
			method: "POST", headers: { ...headers, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		};
		for (;;) {
			const response = await fetch(endpoint, { ...request, signal, redirect: "error", cache: "no-store" });
			if (response.status === 404) return warn("当前管理器不支持此命令，请更新并重启管理器。");
			if (response.status === 401 || response.status === 403) return warn("管理器授权失败，请重新连接工作台。");
			if (!response.ok) return warn("管理器未能完成请求，请检查工作台状态后重试。");
			const data = await response.json();
			signal.throwIfAborted();
			if (!connected()) return warn(disconnected);
			if (normalized === "lan") return lanAddress(data.lan);
			if (normalized === "lan off") return data.lan?.enabled === false
				? info("已关闭局域网并撤销 PIN。") : warn("未能确认已关闭局域网，请在本机工作台检查状态。");
			if (normalized === "wan off") return data.state === "off" && data.enabled === false
				? info("已关闭上云，原地址已失效。") : warn("未能确认已关闭上云，请在本机工作台检查状态。");
			if (normalized === "off") return data.state === "off" && data.enabled === false
				? info("已关闭局域网与上云，原地址与 PIN 已失效。") : warn("未能确认已全部关闭，请在本机工作台检查状态。");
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
		const hint = normalized === "wan" ? "上云可能仍在进行，输入 /web wan 查看或 /web wan off 关闭。" : "请在本机工作台确认状态后重试。";
		if (cancel?.aborted) return warn(`已取消等待。${hint}`);
		if (deadline.aborted) return warn(`等待管理器响应超时。${hint}`);
		return warn(`连接管理器失败。${hint}`);
	}
}

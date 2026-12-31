import { expect, test } from "bun:test";
import { wireCommands } from "../../src/ui/commands.mjs";

// A private manager can publish on a different domain. The command should
// neither derive the address from the local origin nor print stale URLs.
const link = "https://123456789.cloud.example/#pair=357913579";
const online = { phoneLink: link, phonePin: "357913579", state: "online", enabled: true, url: "https://123456789.cloud.example" };
const stale = "https://987654321.cloud.example";
const connecting = { state: "connecting", enabled: true };
const reconnecting = { state: "reconnecting", enabled: true, url: stale };
const off = { state: "off", enabled: false };

async function run({ args = "wan", snapshots = [], timeoutMs = 3000, authorized = true, disconnected = false, cancel, starting = false }) {
	const token = crypto.randomUUID();
	const requests = [];
	let binding = {};
	const controller = new AbortController();
	const manager = Bun.serve({
		hostname: "127.0.0.1", port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			const entry = { method: request.method, path: url.pathname + url.search };
			requests.push(entry);
			if (request.headers.get("authorization") !== `Bearer ${token}`) return new Response(null, { status: 401 });
			if (request.method === "POST") entry.body = await request.json().catch(() => null);
			if (cancel === "during") controller.abort();
			if (cancel === "replaced") binding = {};
			const { status = 200, ...snapshot } = snapshots[Math.min(requests.length, snapshots.length) - 1] ?? {};
			return Response.json(snapshot, { status });
		},
	});
	try {
		let web;
		const notices = [];
		const url = authorized ? `${manager.url.origin}/?token=${token}` : manager.url.origin;
		let waiting = starting;
		wireCommands({
			pi: { registerCommand(name, command) { if (name === "web") web = command; } },
			getStatus() {
				if (waiting) {
					waiting = false;
					return { url: null, starting: true, binding };
				}
				return disconnected ? { url: null, reason: "管理器未连接" } : { url, binding };
			},
			timeoutMs,
		});
		if (cancel === "before") controller.abort();
		const message = await web.handler(args, {
			signal: controller.signal,
			ui: { notify(text, level) { notices.push({ text, level }); } },
		});
		const output = JSON.stringify([web.description, message, notices]);
		expect(output).not.toContain(token);
		expect(output).not.toMatch(/987654321|\?token=|\/web local/);
		if (!["lan", "wan"].includes(args.trim()) || notices.at(-1)?.level !== "info") expect(output).not.toContain("#pair=");
		expect(notices.at(-1)?.text).toBe(message);
		return { message, level: notices.at(-1).level, requests };
	} finally {
		await manager.stop(true);
	}
}

const enable = { path: "/api/cloud", method: "POST", body: { enabled: true } };
const enableLan = { path: "/api/cloud", method: "POST", body: { lanEnabled: true } };
const read = { path: "/api/cloud", method: "GET" };

const lan = { urls: ["http://192.168.3.8:37421", "http://[fd00::8]:37421"], pin: "012345678" };

for (const snapshot of [off, connecting, reconnecting, online, { enabled: false, state: "error" }]) {
	test(`/web lan reads once without changing ${snapshot.state} cloud state`, async () => {
		const pin = lan.pin;
		const { message, level, requests } = await run({ args: " lan ", snapshots: [{ ...snapshot, lan: { ...lan, pin } }] });
		expect(requests).toEqual([enableLan]);
		expect(level).toBe("info");
		for (const url of lan.urls) expect(message).toContain(url);
		expect(message).toMatch(new RegExp(`PIN\\D*${pin}\\b`));
		expect(message).not.toContain("https://");
	});
}

for (const [label, entry, hint] of [
	["no LAN listener", undefined, /本机网络/],
	["offline", { ...lan, urls: [] }, /本机网络/],
	["malformed PIN", { ...lan, pin: "123456" }, /九位 PIN/],
	["unsafe address", { ...lan, urls: ["http://192.168.3.8/?token=hidden", "http://user:hidden@10.0.0.1:80", "http://10.0.0.1/#hidden", "http://hidden.example:88"] }, /本机网络/],
]) {
	test(`/web lan with ${label} withholds credentials`, async () => {
		const { message, level, requests } = await run({ args: "lan", snapshots: [{ ...online, lan: entry }] });
		expect(requests).toEqual([enableLan]);
		expect(level).toBe("warning");
		expect(message).toMatch(hint);
		expect(message).not.toMatch(/hidden|https?:\/\/|\d{6}/);
	});
}

test("/web lan never prints unsafe URLs alongside a usable address", async () => {
	const urls = ["http://10.0.0.1:8080/?token=hidden", lan.urls[0], "http://10.0.0.2:3000/#hidden"];
	const { message, requests } = await run({ args: "lan", snapshots: [{ ...off, lan: { ...lan, urls } }] });
	expect(requests).toEqual([enableLan]);
	expect(message).toContain(lan.urls[0]);
	expect(message).toContain(lan.pin);
	expect(message).not.toMatch(/hidden|10\.0\.0\./);
});

test("/web lan never relays a disconnected manager's token URL", async () => {
	let web;
	wireCommands({ pi: { registerCommand(_, command) { web = command; } },
		getStatus: () => ({ reason: "连接失败：http://127.0.0.1:37421/?token=hidden" }) });
	const message = await web.handler("lan");
	expect(message).toContain("暂不可用");
	expect(message).not.toMatch(/http:|token|hidden/);
});

test("/web waits through reconnecting, never repeats a write and prints the current custom-domain PIN", async () => {
	const { message, level, requests } = await run({ starting: true, snapshots: [connecting, reconnecting, online] });
	expect(requests).toEqual([enable, read, read]);
	expect(level).toBe("info");
	expect(message).toContain(online.url);
	expect(message.split("\n")).toContain(link);
	expect(message.split("\n").filter(line => /^[█▀▄ ]+$/.test(line)).length).toBeGreaterThan(16);
	expect(message.replaceAll(online.url, "")).toMatch(/PIN\D*357913579\b/i);
});

test("/web wan labels a fixed PIN as reusable, never as one-time", async () => {
	const rows = [
		[online, /一次性 PIN  357913579/, /固定/],
		[{ ...online, fixed: true }, /固定 PIN  357913579/, /一次性|2 分钟/],
	];
	for (const [snapshot, shown, absent] of rows) {
		const { message, level } = await run({ snapshots: [snapshot] });
		expect(level).toBe("info");
		expect(message).toMatch(shown);
		expect(message).not.toMatch(absent);
	}
});

test("/web off never enables an already disabled mapping", async () => {
	const { message, requests, level } = await run({ args: "off", snapshots: [off] });
	expect(requests).toEqual([{ ...enable, body: { enabled: false, lanEnabled: false } }]);
	expect(level).toBe("info");
	expect(message).toContain("关闭");
});

test("/web lan off disables LAN without changing cloud state", async () => {
	const { message, requests, level } = await run({ args: "lan off", snapshots: [{ ...online, lan: { enabled: false, urls: [] } }] });
	expect(requests).toEqual([{ ...enable, body: { lanEnabled: false } }]);
	expect(level).toBe("info");
	expect(message).toContain("关闭局域网");
});

test("/web wan off disables cloud without changing LAN state", async () => {
	const { message, requests, level } = await run({ args: "wan off", snapshots: [off] });
	expect(requests).toEqual([{ ...enable, body: { enabled: false } }]);
	expect(level).toBe("info");
	expect(message).toContain("关闭上云");
});

for (const [label, options, expected, pattern] of [
	["unknown command", { args: "of" }, [], /用法|\/web off/],
	["retired local pairing command", { args: "local" }, [], /用法.*\/web off/],
	["no bearer credential", { authorized: false }, [], /管理器|令牌|授权|连接/],
	["disconnected agent", { disconnected: true }, [], /未连接/],
	["cancelled before activation", { cancel: "before" }, [], /取消/],
	["cancelled while enabling", { cancel: "during", snapshots: [online] }, [enable], /取消/],
	["main session replaced while enabling", { cancel: "replaced", snapshots: [online] }, [enable], /会话|取消|连接|切换/],
	["rejected token", { snapshots: [{ status: 401, ...online }] }, [enable], /认证|授权|令牌|登录|管理器/],
	["manager without cloud support", { snapshots: [{ status: 404 }] }, [enable], /管理器|支持|升级/],
	["failed mapping with a stale address", { snapshots: [{ state: "error", enabled: false, url: stale }] }, [enable], /上云|失败|错误/],
	["disabled from tray during startup", { snapshots: [connecting, off] }, [enable, read], /关闭|取消/],
	["legacy address only", { snapshots: [{ ...online, phonePin: undefined }] }, [enable], /九位 PIN/],
	["route as PIN", { snapshots: [{ ...online, phonePin: "123456789" }] }, [enable], /九位 PIN/],
	["different link PIN", { snapshots: [{ ...online, phoneLink: link.replace("357913579", "420681753") }] }, [enable], /链接/],
	["mismatched link", { snapshots: [{ ...online, phoneLink: link.replace("cloud.", "other.") }] }, [enable], /链接/],
	["malformed link", { snapshots: [{ ...online, phoneLink: link + "?more" }] }, [enable], /链接/],
	["invalid six-digit hostname", { snapshots: [{ ...online, url: "https://123456.cloud.example" }] }, [enable], /地址|九位 PIN/],
	["untrusted URL query", { snapshots: [{ ...online, url: online.url + "/?token=private" }] }, [enable], /地址|九位 PIN/],
]) {
	test(`/web: ${label} cannot reveal a PIN or start an unintended mapping`, async () => {
		const { message, requests, level } = await run(options);
		expect(requests).toEqual(expected);
		expect(level).toBe("warning");
		expect(message).toMatch(pattern);
		expect(message).not.toMatch(/https:\/\/|123456789/);
	});
}

test("/web has a bounded wait even if a stale PIN persists during reconnection", async () => {
	const { requests, message, level } = await run({ snapshots: [reconnecting], timeoutMs: 350 });
	expect(requests[0]).toEqual(enable);
	expect(requests.filter(request => request.method !== "GET")).toEqual([enable]);
	expect(level).toBe("warning");
	expect(message).toMatch(/超时/);
}, 3000);

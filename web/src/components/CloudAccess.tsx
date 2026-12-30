import { useEffect, useRef, useState } from "react";
import { Check, Cloud, CloudOff, Copy } from "lucide-react";

const labels = {
	off: "已关闭", connecting: "连接中", reconnecting: "正在重连", online: "已上线", error: "上云失败",
};
type Snapshot = {
	enabled: boolean; state: keyof typeof labels; url?: string; canPair?: boolean; phonePin?: string; message?: string;
	lan?: { urls: string[]; pin?: string };
};

function CopyValue({ value, label }: { value: string; label: string }) {
	const [note, setNote] = useState("");
	async function copy() {
		try {
			await navigator.clipboard.writeText(value);
			setNote("已复制");
		} catch {
			setNote(`请选中${label}手动复制。`);
		}
	}
	return <div className="net-actions">
		<strong className="min-w-0 flex-1 select-all font-mono text-sm" dir="ltr">{value}</strong>
		<button type="button" onClick={copy}>
			{note === "已复制" ? <Check size={16} /> : <Copy size={16} />}复制{label}
		</button>
		<span role="status">{note}</span>
	</div>;
}

export function CloudAccess() {
	const [cloud, setCloud] = useState<Snapshot>();
	const [issue, setIssue] = useState("");
	const [saving, setSaving] = useState(false);
	const pending = useRef<AbortController | null>(null);
	const timer = useRef<number | undefined>(undefined);

	async function update(enabled?: boolean, renew?: string) {
		window.clearTimeout(timer.current);
		pending.current?.abort();
		const request = new AbortController();
		pending.current = request;
		const write = enabled !== undefined || renew !== undefined;
		setSaving(write);
		try {
			const response = await fetch("/api/cloud", {
				method: write ? "POST" : "GET",
				headers: { "X-Herd-Browser": "1", ...(write ? { "Content-Type": "application/json" } : {}) },
				body: write ? JSON.stringify({ enabled, renew }) : undefined,
				cache: "no-store", redirect: "error", signal: AbortSignal.any([request.signal, AbortSignal.timeout(10000)]),
			});
			if (request.signal.aborted) return;
			if (!response.ok) {
				setCloud(undefined);
				setIssue(response.status === 404 ? "此入口无法管理上云。请在电脑的本地工作台或托盘中操作。"
					: response.status === 401 || response.status === 403 ? "请刷新本机工作台后重试。" : "无法确认上云状态，请稍后刷新。");
				return;
			}
			const next: Snapshot = await response.json();
			if (request.signal.aborted) return;
			setIssue("");
			setCloud(next);
			// The tray can also change the mapping. Never repeat a write on timeout.
			timer.current = window.setTimeout(() => void update(), next.state === "connecting" ? 1000 : 3000);
		} catch {
			if (request.signal.aborted) return;
			setCloud(undefined);
			setIssue("暂时无法确认上云状态，请检查本地工作台连接后刷新。");
		} finally {
			if (!request.signal.aborted) setSaving(false);
		}
	}

	useEffect(() => {
		void update();
		return () => {
			pending.current?.abort();
			window.clearTimeout(timer.current);
		};
	}, []);

	return <div className="appearance-scroll network-diagnostics">
		<div className="net-card">
			<div className="net-heading">
				<strong>公网访问</strong>
				<span aria-live="polite" data-connected={cloud?.state === "online"}>
					{cloud ? labels[cloud.state] : issue ? "状态未知" : "正在读取…"}
				</span>
			</div>
			{issue ? <>
				<p role="alert">{issue}</p>
				<div className="net-actions"><button type="button" onClick={() => void update()}>刷新状态</button></div>
			</> : cloud && <>
				<p>在手机上核对完整地址后输入一次性 PIN。每个 PIN 仅用于一台设备，2 分钟内有效，输错 5 次失效。</p>
				{cloud.message && <p role="status">{cloud.message}</p>}
				{cloud.state === "online" && cloud.url && !saving && <>
					<CopyValue key={cloud.url} label="地址" value={cloud.url} />
					{cloud.phonePin && <CopyValue key={cloud.phonePin} label="一次性 PIN" value={cloud.phonePin} />}
					<div className="net-actions">
						{cloud.canPair ? <button type="button" onClick={() => void update(undefined, cloud.url)}>生成新 PIN</button>
							: <p>请在管理器所在电脑上输入 <code>/web</code> 生成一次性 PIN。</p>}
					</div>
				</>}
				<div className="net-actions">
					<button type="button" disabled={saving} onClick={() => void update(!cloud.enabled)}>
						{cloud.enabled ? <CloudOff size={16} /> : <Cloud size={16} />}
						{saving ? "正在更新…" : cloud.enabled ? "关闭上云" : "一键上云"}
					</button>
				</div>
				<p>关闭上云会撤销地址并退出已连接的公网设备。</p>
			</>}
		</div>
		{cloud?.lan && !saving && <div className="net-card">
			<div className="net-heading"><strong>局域网访问</strong></div>
			{cloud.lan.pin ? <>
				<p>同一网络的其他设备打开下方地址，输入 PIN 即可进入。本机无需输入，也不必先上云。</p>
				{cloud.lan.urls.map(url => <CopyValue key={url} label="地址" value={url} />)}
				<CopyValue key={cloud.lan.pin} label="PIN" value={cloud.lan.pin} />
				<p>HTTP 连接不加密，仅在可信 Wi-Fi 下使用。局域网使用独立 PIN，上云成功和关闭上云时都会更换。</p>
			</> : <p>未发现可用的局域网地址。连接 Wi-Fi 或有线网络后会自动更新。</p>}
		</div>}
	</div>;
}

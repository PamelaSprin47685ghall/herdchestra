import { useEffect, useRef, useState } from "react";
import { Activity, Check, Copy, Square } from "lucide-react";
import type { BridgeClient, ConnectionState } from "../protocol/client";
import { measureHealth, NETWORK_SAMPLES, parseNetworkResult, summarizeNetwork, type NetworkResult } from "../lib/network-diagnostics";
import { NetworkHistory } from "./NetworkHistory";
import "../styles/network-diagnostics.css";

const labels: Record<ConnectionState, string> = {
	connected: "已连接", connecting: "连接中", reconnecting: "正在重连", offline: "已断开", unauthorized: "登录已失效",
};
const storageKey = "herd.network.last.v1";
const ms = (n: number | null | undefined) => n == null ? "—" : n + " ms";
function previousTest() {
	try { return parseNetworkResult(localStorage.getItem(storageKey)); } catch { return null; }
}

export function NetworkDiagnostics({ client }: { client: BridgeClient }) {
	const [connection, setConnection] = useState(client.state);
	const [result, setResult] = useState(previousTest);
	const [live, setLive] = useState<NetworkResult["samples"] | null>(null);
	const [note, setNote] = useState("");
	const [copied, setCopied] = useState(false);
	const active = useRef<AbortController | null>(null);
	const samples = live ?? result?.samples ?? [];
	const stats = summarizeNetwork(samples);
	const socket = client.networkInfo();
	const date = result ? new Date(result.at).toLocaleString() : "";
	const host = location.host;

	function stop(message = "") {
		active.current?.abort();
		active.current = null;
		setLive(null);
		setNote(message);
	}

	useEffect(() => {
		const unsubscribe = client.subscribe((_, next) => setConnection(next));
		const pause = () => {
			if (document.hidden && active.current) stop("已停止测试。请保持页面在前台再试。");
		};
		document.addEventListener("visibilitychange", pause);
		return () => {
			document.removeEventListener("visibilitychange", pause);
			unsubscribe();
			active.current?.abort();
			active.current = null;
		};
	}, [client]);

	async function test() {
		if (active.current) return;
		const run = new AbortController();
		active.current = run;
		setNote("");
		setCopied(false);
		setLive([]);
		const next: NetworkResult["samples"] = [];
		for (let i = 0; i < NETWORK_SAMPLES; i++) {
			if (i) await new Promise(resolve => setTimeout(resolve, 500));
			if (run.signal.aborted) return;
			const sample = await measureHealth(run.signal);
			if (run.signal.aborted) return;
			next.push(sample);
			setLive([...next]);
		}
		const complete = { at: Date.now(), samples: next };
		try { localStorage.setItem(storageKey, JSON.stringify(complete)); } catch { /* Storage is optional. */ }
		setResult(complete);
		stop();
	}

	async function copy() {
		const text = [
			host + " · " + date,
			"工作台请求  平均 " + ms(stats.average) + "  波动 " + ms(stats.jitter) + "  最慢 " + ms(stats.slowest),
			"失败 " + stats.failed + "/" + samples.length + "  样本(ms) " + samples.map(n => n ?? "×").join(", "),
			"WebSocket " + labels[connection] + "  最近建连 " + ms(socket.handshake) + "  本页近一小时重连 " + socket.reconnects + " 次",
		].join("\n");
		try { await navigator.clipboard.writeText(text); setCopied(true); setNote(""); }
		catch { setNote("无法复制，可截屏保存结果。"); }
	}

	const maximum = Math.max(1, stats.slowest ?? 0);
	return <div className="appearance-scroll network-diagnostics">
		<div className="net-heading">
			<strong>{host}</strong><span data-connected={connection === "connected"}>{labels[connection]}</span>
		</div>
		<NetworkHistory client={client} />
		<p>手动测试会连续请求工作台 {NETWORK_SAMPLES} 次，结果仅保存在本机当前站点，不计入自动统计。</p>
		<div className="net-card">
			<div className="net-heading"><strong>工作台往返时间</strong>
				<span aria-live="polite">{live ? `测试中 ${live.length} / ${NETWORK_SAMPLES}` : result ? "上次测试" : "待测试"}</span>
			</div>
			{!live && result && <p>{date}</p>}
			<div className="net-bars" aria-label="逐次请求耗时（毫秒）">
				{Array.from({ length: NETWORK_SAMPLES }, (_, i) => {
					const sample = samples[i];
					return <div key={i} className="net-sample" data-error={sample === null}
						aria-label={`第 ${i + 1} 次：${sample === null ? "失败" : ms(sample)}`}>
						<span>{sample === null ? "×" : sample ?? "·"}</span>
						<i style={{ height: sample == null ? 3 : Math.max(4, 60 * sample / maximum) }} />
					</div>;
				})}
			</div>
			<dl className="net-stats">
				<div><dt>平均耗时</dt><dd>{ms(stats.average)}</dd></div>
				<div><dt>波动</dt><dd>{ms(stats.jitter)}</dd></div>
				<div><dt>最慢一次</dt><dd>{ms(stats.slowest)}</dd></div>
				<div><dt>失败次数</dt><dd>{samples.length ? `${stats.failed} / ${samples.length}` : "—"}</dd></div>
			</dl>
			<div className="net-actions">
				<button type="button" onClick={live ? () => stop("本次测试已停止。") : test}>
					{live ? <Square size={14} /> : <Activity size={16} />}{live ? "停止测试" : result ? "重新测试" : "测试连接"}
				</button>
				{!live && result && <button type="button" onClick={copy}>
					{copied ? <Check size={16} /> : <Copy size={16} />}{copied ? "已复制" : "复制结果"}
				</button>}
			</div>
			{note && <p role="status">{note}</p>}
			{stats.failed > 0 && <p>× 表示请求失败或超过 6 秒。请检查网络及登录状态。</p>}
		</div>
		<p>耗时包含浏览器到工作台的 HTTP 请求和响应，不含模型推理。波动是相邻成功请求耗时差的平均绝对值。</p>
		<div className="net-heading"><strong>WebSocket 实时连接</strong>
			{connection === "offline" && <button type="button" onClick={() => client.reconnect()}>立即重连</button>}
		</div>
		<dl className="net-stats">
			<div><dt>最近建连</dt><dd>{ms(socket.handshake)}</dd></div>
			<div><dt>本页近一小时重连</dt><dd>{socket.reconnects} 次</dd></div>
		</dl>
		<p>建连时间只计 WebSocket 握手。重连统计从本页打开后开始，刷新页面会清零。</p>
	</div>;
}

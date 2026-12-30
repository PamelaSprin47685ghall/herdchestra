import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { BridgeClient } from "../protocol/client";
import { isRecord } from "../protocol/guards";
import { diagnosticHost } from "../lib/network-diagnostics";

const periods = { "24h": "24 小时", "7d": "7 天", "30d": "30 天", all: "累计" } as const;
type Period = keyof typeof periods;
type Line = {
	route: "A" | "B" | "C"; host: string; samples: number; latency: number | null; jitter: number | null;
	timeouts: number; drops: number; buckets: (number | null)[]; first: number | null; last: number | null;
};
type History = { period: Period; lines: Line[]; updated: number };
const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const optional = (n: unknown) => n === null || count(n);
function valid(value: unknown, period: Period): value is History {
	return isRecord(value) && value.period === period && count(value.updated) &&
		Array.isArray(value.lines) && [2, 3].includes(value.lines.length) && value.lines.every((line, index) =>
			isRecord(line) && line.route === "ABC"[index] && typeof line.host === "string" &&
			[line.samples, line.timeouts, line.drops].every(count) &&
			[line.first, line.last, line.latency, line.jitter].every(optional) &&
			Array.isArray(line.buckets) && line.buckets.length === ({ "24h": 12, "7d": 14, "30d": 15, all: 0 })[period] &&
			line.buckets.every(optional));
}
const ms = (n: number | null) => n === null ? "—" : n + " ms";
const when = (n: number | null) => n === null ? "—" : new Date(n).toLocaleString("zh-CN", {
	month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
});

function Trend({ lines, period }: History) {
	const maximum = Math.max(1, ...lines.flatMap(line => line.buckets.map(n => n ?? 0)));
	const step = { "24h": "2 小时", "7d": "12 小时", "30d": "2 天", all: "" }[period];
	if (!step || !lines.some(line => line.samples)) return null;
	return <div className="nh-trend">
		<div className="net-heading"><strong>平均延迟趋势</strong><span>每格 {step}</span></div>
		<div className="nh-bars" role="img" aria-label="从左至右由早到晚，每格按线路顺序显示，空白表示没有样本">
			{lines[0].buckets.map((_, index) => <div key={index}>
				{lines.map(line => {
					const n = line.buckets[index];
					return <i key={line.route} data-route={line.route} title={line.route + " · " + ms(n)}
						style={{ height: n == null ? 0 : Math.max(3, 56 * n / maximum) }} />;
				})}
			</div>)}
		</div>
		<div className="nh-axis"><span>{periods[period]}前</span><span>空白时段无样本</span><span>现在</span></div>
	</div>;
}

function Comparison(data: History) {
	const { lines, period } = data;
	const rows: [string, (line: Line) => string][] = [
		["平均延迟", line => ms(line.latency)],
		["平均抖动", line => ms(line.jitter)],
		["意外断线", line => line.drops + " 次"],
		["探测超时", line => line.timeouts + " 次"],
		["有效样本", line => line.samples.toLocaleString()],
	];
	if (period === "all") rows.push(["开始记录", line => when(line.first)]);
	rows.push(["最近记录", line => when(line.last)]);
	return <>
		<table data-count={lines.length} aria-label="各线路的 Socket.IO 长轮询质量">
			<thead><tr><th scope="col">指标</th>{lines.map(line => <th scope="col" key={line.route}>
				<span data-route={line.route}><span className="nh-prefix">线路 </span>{line.route}</span>
				{location.host === line.host && <small>当前</small>}
			</th>)}</tr></thead>
			<tbody>{rows.map(([label, render]) => <tr key={label}>
				<th scope="row">{label}</th>
				{lines.map(line => <td key={line.route}>{line.last == null ? "—" : render(line)}</td>)}
			</tr>)}</tbody>
		</table>
		{lines.some(line => line.last == null) && <p className="nh-empty">
			{lines.every(line => line.last == null) ? "暂无记录" : "线路 " + lines.filter(line => line.last == null).map(line => line.route).join("、") + " 暂无记录"}。在对应入口打开工作台并保持在前台，即可自动采样。
		</p>}
		<Trend {...data} />
		<div className="nh-hosts">{lines.map(line => <span key={line.route} data-route={line.route}>{line.route} · {diagnosticHost(line.host)}</span>)}</div>
	</>;
}

export function NetworkHistory({ client }: { client: BridgeClient }) {
	const [period, setPeriod] = useState<Period>("24h");
	const [history, setHistory] = useState<History | null>(null);
	const [error, setError] = useState(false);
	const [refresh, setRefresh] = useState(0);
	const [disabled, setDisabled] = useState(false);
	useEffect(() => {
		if (disabled) return;
		let current: AbortController | undefined;
		async function load() {
			if (document.hidden || current) return;
			const request = new AbortController();
			current = request;
			const timeout = window.setTimeout(() => request.abort(), 12_000);
			try {
				const value = await client.fetchNetworkHistory(period, request.signal);
				if (current !== request) return;
				if (isRecord(value) && value.disabled === true) { setDisabled(true); return; }
				if (!valid(value, period)) throw new Error("Invalid history");
				setHistory(value);
				setError(false);
			} catch {
				if (current === request) setError(true);
			} finally {
				window.clearTimeout(timeout);
				if (current === request) current = undefined;
			}
		}
		void load();
		const interval = window.setInterval(load, 30_000);
		document.addEventListener("visibilitychange", load);
		return () => {
			window.clearInterval(interval);
			document.removeEventListener("visibilitychange", load);
			current?.abort();
			current = undefined;
		};
	}, [client, period, refresh, disabled]);
	if (disabled) return null;
	const data = history?.period === period ? history : null;
	return <section className="net-card nh" aria-label="线路对比">
		<div className="net-heading"><strong>线路对比</strong>
			<button type="button" aria-label="刷新线路对比" onClick={() => setRefresh(n => n + 1)}>
				{data && <span>{new Date(data.updated).toLocaleTimeString("zh-CN", { hour12: false })} 更新</span>}
				<RefreshCw size={14} />
			</button>
		</div>
		<div className="nh-periods" role="group" aria-label="统计范围">
			{(Object.keys(periods) as Period[]).map(key => <button key={key} type="button" aria-pressed={period === key}
				onClick={() => { setPeriod(key); setError(false); }}>{periods[key]}</button>)}
		</div>
		{error && <p role="status">暂时无法更新线路数据，请点击刷新重试。</p>}
		{!data && !error && <p role="status">正在读取线路数据…</p>}
		{data && <Comparison {...data} />}
		<details>
			<summary>统计方式与隐私</summary>
			<p>工作台按入口汇总所有已登录的前台页面。每 30 秒用现有 Socket.IO 长轮询连接测一次往返时间，超过 8 秒计为超时。抖动是同一连接相邻成功样本的耗时差绝对值的平均值。</p>
			<p>断线只统计管理器观察到的前台异常断开。正常关闭、主动退出和后台暂停不计入。未连上工作台的请求无法统计。比较次数时请同时看样本量。</p>
			<p>最近 30 天保留分钟汇总，累计从启用时起按全部样本计算。只保存线路、时间与统计量，不记录消息、IP 或设备标识。</p>
		</details>
	</section>;
}

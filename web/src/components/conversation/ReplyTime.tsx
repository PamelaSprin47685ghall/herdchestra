import { useEffect, useState } from "react";
import { toast } from "sonner";
import { durationText, messageTime, validTime } from "../../lib/reply-time";
import type { UiMessage } from "../../protocol/types";

export function MessageTime({ timestamp, label }: { timestamp?: number; label: string }) {
	if (!validTime(timestamp)) return null;
	const { time, full, iso } = messageTime(timestamp);
	return <button type="button" className="message-time text-muted-foreground text-xs tabular-nums"
		title={full} aria-label={label + " " + full} onClick={() => toast(label + " " + full, { duration: 2500 })}>
		<time dateTime={iso}>{time}</time>
	</button>;
}

// Only this small component ticks. A long transcript never rerenders on a timer.
function LiveDuration({ start }: { start: number }) {
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		const tick = () => setNow(Date.now());
		tick();
		const timer = window.setInterval(tick, 1000);
		document.addEventListener("visibilitychange", tick);
		return () => {
			window.clearInterval(timer);
			document.removeEventListener("visibilitychange", tick);
		};
	}, [start]);
	return <span role="timer">{durationText(now - start)}</span>;
}

export function ReplyTime({ timing, start, inline }: {
	timing?: UiMessage["replyTiming"]; start?: number; inline: boolean;
}) {
	if (!start && !timing) return null;
	const status = timing?.outcome === "aborted" ? "已中断 · " : timing?.outcome === "failed" ? "回复失败 · " : "";
	return <span className={"reply-time text-muted-foreground tabular-nums " + (inline ? "shrink-0" : "reply-time-row")}>
		{inline && "· "}
		{start ? <>{!inline && "正在工作 · "}<LiveDuration start={start} /></> :
			timing && <>{status}耗时 {durationText(timing.endedAt - timing.startedAt)}</>}
	</span>;
}

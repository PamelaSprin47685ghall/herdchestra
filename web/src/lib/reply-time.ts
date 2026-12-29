import type { UiMessage } from "../protocol/types";

export function validTime(value: unknown): value is number {
	return typeof value === "number" && value > 0 && value <= 8.64e15;
}

export function replyTiming(value: unknown): UiMessage["replyTiming"] {
	if (!value || typeof value !== "object") return;
	const { startedAt, endedAt, outcome } = value as Record<string, unknown>;
	if (validTime(startedAt) && validTime(endedAt) && endedAt >= startedAt &&
		(outcome === "completed" || outcome === "failed" || outcome === "aborted")) {
		return { startedAt, endedAt, outcome };
	}
}

// Anchor elapsed time to this device on receipt, independent of server clock skew.
export function localReplyStart(elapsed: unknown) {
	return typeof elapsed === "number" && Number.isFinite(elapsed) && elapsed >= 0 ? Date.now() - elapsed : null;
}

export function durationText(ms: number) {
	const seconds = Math.floor(Math.max(0, ms) / 1000);
	const hours = Math.floor(seconds / 3600);
	const minutes = Math.floor(seconds / 60) % 60;
	return [hours && hours + " 小时", (minutes || hours) && minutes + " 分", seconds % 60 + " 秒"].filter(Boolean).join(" ");
}

const pad = (n: number) => String(n).padStart(2, "0");

export function messageTime(timestamp: number) {
	const d = new Date(timestamp);
	const time = pad(d.getHours()) + ":" + pad(d.getMinutes());
	const full = d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + time + ":" + pad(d.getSeconds());
	return { time, full, iso: d.toISOString() };
}

export function dayDivider(timestamp?: number, previous?: number, today = new Date()) {
	if (!validTime(timestamp)) return;
	const date = new Date(timestamp);
	const day = date.toDateString();
	if (validTime(previous) && new Date(previous).toDateString() === day) return;
	if (day === today.toDateString()) return validTime(previous) ? "今天" : undefined;
	const yesterday = new Date(today);
	yesterday.setDate(today.getDate() - 1);
	if (day === yesterday.toDateString()) return "昨天";
	const year = date.getFullYear() === today.getFullYear() ? "" : date.getFullYear() + " 年 ";
	return year + (date.getMonth() + 1) + " 月 " + date.getDate() + " 日";
}
